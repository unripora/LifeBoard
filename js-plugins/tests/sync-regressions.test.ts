/// <reference path="../types/index.d.ts" />

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildPushContext, pushBatch, runSync, runSyncTaskStep } from '../ezbookkeeping/eb-sync.js';
import { findLatestBill } from '../ezbookkeeping/eb-dataset.js';
import { loadState, saveState } from '../ezbookkeeping/eb-state.js';
import { applyRepair, restoreSkipped } from '../ezbookkeeping/eb-repair.js';

const defaults = { account: '现金', expenseCategory: '餐饮', incomeCategory: '' };
const config = { baseUrl: 'https://example.test', token: '测试令牌', timezone: 'Asia/Shanghai' };

function fixture(count: number) {
    const files = new Map<string, string>();
    const posted: unknown[] = [];
    const records = Array.from({ length: count }, (_, i) => ({
        seq: i + 1,
        id: `aa-${i + 1}`,
        at: 1_800_000_000_000 + i * 1000,
        data: {
            source: 'autoaccounting', billId: i + 1, type: 'Expend', money: 10,
            fee: 0, time: 1_800_000_000_000 + i * 1000, currency: 'CNY',
            shopName: '', shopItem: '', cateName: '餐饮-其他', accountNameFrom: '现金',
            accountNameTo: '', bookName: '', app: '', channel: '', tags: '',
            remark: '', state: 'Edited', revision: `rev-${i + 1}`,
        },
    }));
    const query = ({ afterSeq, limit }: { afterSeq: number; limit: number }) => {
        const available = records.filter((record) => record.seq > afterSeq);
        const page = available.slice(0, limit);
        return {
            records: page, nextSeq: page.at(-1)?.seq ?? afterSeq,
            hasMore: available.length > page.length, hasGap: false,
            earliestSeq: 1, lastSeq: count,
        };
    };
    const accounts = [{ id: 'account', name: '现金', hidden: false }];
    const category = { id: 'category', name: '餐饮', type: 2, children: [
        { id: 'child', name: '其他', type: 2, children: [] },
    ] };
    const client = {
        accounts: async () => accounts,
        categories: async () => [category],
        addTransaction: async (body: unknown) => { posted.push(body); return `tx-${posted.length}`; },
        recentTransactions: async () => ({ items: [], hasMore: false }),
    };
    globalThis.ctx = {
        files: { read: (key: string) => files.get(key) ?? null,
            write: (key: string, value: string) => { files.set(key, value); } },
        credentials: { get: () => '' },
        log: { i() {}, w() {}, e() {} },
        dataset: { query },
        http: { request: async (_method: string, url: string, body: string) => {
            let result: unknown;
            if (url.includes('/accounts/list')) result = accounts;
            else if (url.includes('/categories/list')) result = { 2: [{
                id: 'category', name: '餐饮', type: 2,
                subCategories: [{ id: 'child', name: '其他', type: 2 }],
            }] };
            else if (url.includes('/transactions/list')) result = { items: [] };
            else if (url.includes('/transactions/add')) {
                posted.push(JSON.parse(body)); result = { id: `tx-${posted.length}` };
            } else throw new Error(`未模拟接口：${url}`);
            return { ok: true, status: 200, body: '', json: { success: true, result } };
        } },
    } as any;
    return { records, posted, client };
}

for (const count of [120, 420]) {
    test(`分批同步 ${count} 条账单，页内停批后继续且零漏单`, async () => {
        const f = fixture(count);
        const state = loadState();
        const push = await buildPushContext(f.client as any, defaults, state, false);
        let cursor = 0;
        let done = false;
        for (let batch = 0; batch < 20 && !done; batch++) {
            const result = await pushBatch(push, cursor, { maxPush: 50, budgetMs: 60_000 });
            assert.equal(result.cursor, state.consumedSeq, '返回游标必须等于实际消费位置');
            if (batch === 0) {
                assert.equal(result.cursor, 50);
                assert.equal(result.done, false);
            }
            cursor = result.cursor;
            done = result.done;
        }
        assert.equal(done, true);
        assert.equal(cursor, count);
        assert.equal(f.posted.length, count);
        assert.equal(Object.keys(state.bills).length, count);
    });
}

test('页内耗尽时间预算时不标记完成、不越过未处理账单', async () => {
    const f = fixture(5);
    const state = loadState();
    const originalNow = Date.now;
    let clock = 0;
    Date.now = () => clock;
    try {
        f.client.addTransaction = async (body: unknown) => {
            f.posted.push(body); clock += 20; return `tx-${f.posted.length}`;
        };
        const push = await buildPushContext(f.client as any, defaults, state, false);
        const result = await pushBatch(push, 0, { budgetMs: 10 });
        assert.equal(result.cursor, 1);
        assert.equal(result.done, false);
        assert.equal(f.posted.length, 1);
    } finally {
        Date.now = originalNow;
    }
});

test('后台任务使用落盘游标，不采纳过期的页尾游标', async () => {
    const f = fixture(120);
    const state = loadState();
    state.consumedSeq = 50;
    state.reconciledAt = 1;
    saveState(state);
    const result = await runSyncTaskStep(config, defaults, '200', 60_000);
    assert.equal(result.cursor, 100);
    assert.equal(result.finished, false);
    assert.equal(f.posted.length, 50);
});

test('崩溃恢复后已存在映射的 pending 不再重复新增交易', async () => {
    const f = fixture(1);
    const state = loadState();
    state.consumedSeq = 1;
    state.reconciledAt = 1;
    state.bills['1'] = { revision: 'rev-1', transactionId: 'existing', timeSec: 1_800_000_000 };
    state.pending.push({ seq: 1, revision: 'rev-1', bill: f.records[0].data as any,
        reason: '崩溃前遗留', attempts: 1 });
    saveState(state);
    await runSync(config, defaults, false);
    assert.equal(f.posted.length, 0);
    assert.equal(loadState().pending.length, 0);
});

test('清空后的缺口只核对一次，重新发布的第一笔仍可读取', async () => {
    const f = fixture(1);
    const state = loadState();
    state.consumedSeq = 3;
    let cleared = true;
    let reconciles = 0;
    f.client.recentTransactions = async () => { reconciles++; return { items: [], hasMore: false }; };
    ctx.dataset.query = ({ afterSeq }) => ({
        records: cleared || afterSeq >= 8 ? [] : [{ ...f.records[0], seq: 8 }],
        hasMore: false, hasGap: afterSeq < 7, earliestSeq: cleared ? null : 8,
        lastSeq: cleared ? 7 : 8, nextSeq: cleared ? afterSeq : 8, updatedAt: 0,
    });
    const push = await buildPushContext(f.client as any, defaults, state, false);
    const result = await pushBatch(push, state.consumedSeq);
    assert.equal(result.hasGap, true);
    assert.equal(result.cursor, 7);
    assert.equal(loadState().consumedSeq, 7);
    await pushBatch(push, state.consumedSeq);
    cleared = false;
    await pushBatch(push, state.consumedSeq);
    assert.equal(reconciles, 1);
    assert.equal(f.posted.length, 1);
    assert.equal(state.consumedSeq, 8);
});

test('已核对的账单即使还在待修复和已跳过中，也不能被手动重推', async () => {
    const f = fixture(1);
    const state = loadState();
    state.bills['1'] = { revision: 'rev-1', transactionId: 'existing', timeSec: 1_800_000_000 };
    state.pending.push({ seq: 1, revision: 'rev-1', bill: f.records[0].data as any,
        reason: '崩溃前遗留', attempts: 1 });
    const result = await applyRepair(f.client as any, defaults, state, { billId: 1, sourceAccountId: 'account' });
    assert.equal(f.posted.length, 0);
    assert.equal(result.skipped, true);
    assert.equal(loadState().pending.length, 0);
    assert.equal(loadState().bills['1'].transactionId, 'existing');
    state.skipped.push({ billId: 1, kind: 'manual-ignore', reason: '旧状态', at: 1 });
    assert.equal(restoreSkipped(state, 1).ok, false);
    assert.equal(loadState().pending.length, 0);
    assert.equal(loadState().skipped.length, 0);
});

test('完整扫描可找到第一万条之后的账单，避免误报上游删除', () => {
    fixture(10_001);
    assert.equal(findLatestBill(10_001)?.billId, 10_001);
});
