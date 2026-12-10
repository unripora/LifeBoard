/**
 * 自动记账数据源（provider）——把同机自动记账里已整理的账单发布到数据集。
 *
 * ## 为什么全量拉 + 本地 diff
 *
 * 4 月版没有 `/bill/export/list`，但两版都有 `/bill/range?start=0`，
 * 且字段同为 `BillInfoModel`。一次拉全量、本地比对 revision，账单时间被改早
 * 也不会漏；代价是每次多传几十 KB，换来的是一套逻辑覆盖所有版本。
 *
 * ## 为什么不直接依赖宿主淘汰
 *
 * 数据集按 `maxRecords` 淘汰最旧记录。若 provider 一上来就塞超过上限的账单，
 * consumer 首次读取就会 `hasGap`。所以发布前自己按「最新 N 条」截断。
 *
 * ## 自愈
 *
 * 用户可能清空数据集，而本地索引仍以为「都发过了」。每轮先用 `dataset.info`
 * 比对 `lastSeq`，发现为空或回退就丢弃索引、全量重发。
 */

/// <reference path="../types/index.d.ts" />

import type {
    ActionResult,
    AuthState,
    FetchResult,
    LoginResult,
    PluginHealth,
    UiNode,
} from '../types/plugin-contract.js';
import type { BillDataV1, RawBill } from '../shared-src/bills/contract.js';
import { BILLS_KEY, BILLS_SCHEMA, recordIdOf } from '../shared-src/bills/contract.js';
import type { AccountDataV1, RawAsset } from '../shared-src/accounts/contract.js';
import {
    ACCOUNTS_KEY,
    ACCOUNTS_SCHEMA,
    accountRecordId,
    normalizeAccount,
} from '../shared-src/accounts/contract.js';
import {
    inWindow,
    keepLatest,
    normalize,
    shouldInclude,
    withRevision,
} from '../shared-src/bills/normalize.js';
import { buildDetail } from './ui.js';
import type { ProviderStatus } from './ui.js';

/** 自动记账固定端口；保留可覆盖入口给调试用 */
const DEFAULT_BASE_URL = 'http://127.0.0.1:52045';
/** 发布回溯窗口：0 表示不限，历史账单全部纳入；总量由 MAX_PUBLISH_RECORDS 控制 */
const SYNC_WINDOW_DAYS = 0;
/** 单轮发布上限；与 manifest `maxRecords` 对齐，保证首次发布不产生 hasGap */
const MAX_PUBLISH_RECORDS = 20000;
/** 单次 publish 条数（宿主上限 500，留余量） */
const PUBLISH_BATCH = 400;

const INDEX_FILE = 'publish-index.json';
const LAST_RUN_FILE = 'last-run.json';
const LOG_FILE = 'log.json';

interface PublishIndex {
    version: number;
    /** 上次发布后的数据集游标 */
    lastSeq: number;
    /** billId → 已发布的 revision 与账单时间（时间用于窗口裁剪） */
    entries: Record<string, { rev: string; time: number }>;
}

interface LastRun {
    at: number;
    pulled: number;
    changed: number;
    published: number;
    lastSeq: number;
    message: string;
    /** 本次发布的账户条数（accounts.v1） */
    accounts?: number;
    /** 账户清单发布失败的原因；成功为空 */
    accountsMessage?: string;
}

interface LogLine {
    at: number;
    level: 'i' | 'w' | 'e';
    text: string;
}

// ---------------------------------------------------------------------------
// 日志与落盘
// ---------------------------------------------------------------------------

function log(level: 'i' | 'w' | 'e', text: string): void {
    try {
        const lines = readJson<LogLine[]>(LOG_FILE, []);
        lines.unshift({ at: Date.now(), level, text });
        writeJson(LOG_FILE, lines.slice(0, 20));
    } catch {
        // 日志失败不能影响发布
    }
    try {
        if (level === 'e') ctx.log.e('autoaccounting', text);
        else if (level === 'w') ctx.log.w('autoaccounting', text);
        else ctx.log.i('autoaccounting', text);
    } catch {
        // 同上
    }
}

function readJson<T>(file: string, fallback: T): T {
    try {
        const text = ctx.files.read(file);
        if (!text) return fallback;
        return JSON.parse(text) as T;
    } catch {
        return fallback;
    }
}

function writeJson(file: string, value: unknown): void {
    ctx.files.write(file, JSON.stringify(value));
}

function readIndex(): PublishIndex {
    const index = readJson<PublishIndex>(INDEX_FILE, { version: 1, lastSeq: 0, entries: {} });
    if (!index || typeof index !== 'object' || !index.entries) {
        return { version: 1, lastSeq: 0, entries: {} };
    }
    return index;
}

function baseUrl(): string {
    const override = ctx.credentials.get('aaBaseUrl');
    return (override && override.trim()) || DEFAULT_BASE_URL;
}

function sha256Of(bytes: number[]): string {
    return ctx.crypto.sha256Hex(bytes);
}

// ---------------------------------------------------------------------------
// 网络
// ---------------------------------------------------------------------------

/** 健康检查：自动记账根路径返回版本字符串 */
async function probe(): Promise<boolean> {
    try {
        const res = await ctx.http.get(`${baseUrl()}/`, { timeoutMs: 3000 });
        return res.ok;
    } catch {
        return false;
    }
}

/**
 * 全量拉账单。
 *
 * 任何失败都抛 Error（由调用方转成可读结果），**绝不返回空数组冒充「没账单」**。
 */
async function pullBills(): Promise<RawBill[]> {
    const url = `${baseUrl()}/bill/range?start=0&end=${Date.now()}`;
    let res;
    try {
        res = await ctx.http.get(url, { timeoutMs: 30000 });
    } catch (error) {
        const kind = ctx.http.lastError();
        throw new Error(
            kind === 'connect' || kind === 'dns'
                ? '自动记账本地服务未响应（本插件需与自动记账同机运行）'
                : `请求自动记账失败：${messageOf(error)}`,
        );
    }
    if (!res.ok) {
        throw new Error(
            res.status === 403
                ? '自动记账拒绝了访问（仅允许本机 127.0.0.1，请确认二者在同一台手机）'
                : `自动记账返回 HTTP ${res.status}`,
        );
    }

    const body = res.json as { code?: number; msg?: string; data?: unknown } | null;
    if (!body || body.code !== 200) {
        throw new Error(`自动记账返回异常：${body?.msg ?? '响应不是有效 JSON'}`);
    }
    if (!Array.isArray(body.data)) {
        throw new Error('自动记账响应缺少账单数组');
    }
    return body.data as RawBill[];
}

function messageOf(error: unknown): string {
    if (error && typeof error === 'object' && 'message' in error) {
        return String((error as { message: unknown }).message);
    }
    return String(error);
}

/**
 * 拉取账户清单（`/assets/list`）。
 *
 * 与账单一样，失败抛错而不是返回空数组——空清单会以 `replace` 清空数据集，
 * 把「服务没响应」误判成「账户全被删了」。
 */
async function pullAccounts(): Promise<AccountDataV1[]> {
    let res;
    try {
        res = await ctx.http.get(`${baseUrl()}/assets/list`, { timeoutMs: 10000 });
    } catch (error) {
        throw new Error(`请求账户清单失败：${messageOf(error)}`);
    }
    if (!res.ok) throw new Error(`账户清单返回 HTTP ${res.status}`);
    const body = res.json as { code?: number; msg?: string; data?: unknown } | null;
    if (!body || body.code !== 200) {
        throw new Error(`账户清单返回异常：${body?.msg ?? '响应不是有效 JSON'}`);
    }
    if (!Array.isArray(body.data)) throw new Error('账户清单响应缺少数组');
    const accounts: AccountDataV1[] = [];
    for (const item of body.data as RawAsset[]) {
        const account = normalizeAccount(item);
        if (account) accounts.push(account);
    }
    return accounts;
}

/**
 * 发布账户清单：整表 `replace`，账户被删后数据集不会残留旧记录。
 *
 * 账户数量很小，单批即可；真超过宿主上限时截断并记日志，不拆批——
 * 半份镜像比明确的告警更危险。
 */
async function publishAccounts(): Promise<{ pulled: number; published: number }> {
    const accounts = await pullAccounts();
    const records = accounts
        .slice(0, PUBLISH_BATCH)
        .map((account) => ({
            id: accountRecordId(account.assetId),
            at: Date.now(),
            data: account,
        }));
    if (accounts.length > records.length) {
        log('w', `账户 ${accounts.length} 个，超过单批 ${PUBLISH_BATCH}，仅发布前 ${records.length} 个`);
    }
    const result = ctx.dataset.publish({
        key: ACCOUNTS_KEY,
        schema: ACCOUNTS_SCHEMA,
        mode: 'replace',
        cursor: String(Date.now()),
        records,
    });
    return { pulled: accounts.length, published: result.accepted };
}

// ---------------------------------------------------------------------------
// 数据集自检
// ---------------------------------------------------------------------------

/**
 * 读数据集元信息；从未发布过返回 null。
 *
 * 只把 `DATASET_NOT_FOUND` 当成「空」，其它错误照常抛出——
 * 把权限/装配错误当成空会导致每轮都全量重发。
 */
function datasetInfo(
    key: string = BILLS_KEY,
    schema: number = BILLS_SCHEMA,
): { recordCount: number; lastSeq: number } | null {
    try {
        const info = ctx.dataset.info({ provider: ctx.pluginId(), key, schema });
        return { recordCount: info.recordCount, lastSeq: info.lastSeq };
    } catch (error) {
        if (messageOf(error).includes('DATASET_NOT_FOUND')) return null;
        throw error;
    }
}

// ---------------------------------------------------------------------------
// 发布主流程
// ---------------------------------------------------------------------------

interface PublishOutcome {
    pulled: number;
    changed: number;
    published: number;
    lastSeq: number;
    skipped: number;
    /** 本次发布的账户条数 */
    accounts: number;
    /** 账户清单发布失败原因；成功为空串 */
    accountsMessage: string;
}

async function runPublish(dryRun: boolean): Promise<PublishOutcome> {
    const now = Date.now();
    const raw = await pullBills();

    const bills: BillDataV1[] = [];
    let skipped = 0;
    for (const item of raw) {
        if (!shouldInclude(item)) continue;
        if (typeof item.time === 'number' && !inWindow(item.time, now, SYNC_WINDOW_DAYS)) continue;
        const data = normalize(item);
        if (!data) {
            skipped++;
            continue;
        }
        bills.push(data);
    }

    // 先自检再 diff：数据集被清空过时，本地索引必须整体作废
    let info: { recordCount: number; lastSeq: number } | null = null;
    try {
        info = datasetInfo();
    } catch (error) {
        throw new Error(`读取数据集状态失败：${messageOf(error)}`);
    }

    let index = readIndex();
    const needsFullRepublish = !info || info.recordCount === 0 || info.lastSeq < index.lastSeq;
    if (needsFullRepublish) {
        if (index.lastSeq > 0 || Object.keys(index.entries).length > 0) {
            log('w', '数据集为空或游标回退，丢弃本地索引并全量重发');
        }
        index = { version: 1, lastSeq: 0, entries: {} };
    }

    const revised = bills.map((item) => withRevision(item, sha256Of));
    const changed = revised.filter(
        (item) => index.entries[String(item.billId)]?.rev !== item.revision,
    );
    const selected = keepLatest(changed, MAX_PUBLISH_RECORDS);

    if (dryRun) {
        return {
            pulled: raw.length,
            changed: selected.length,
            published: 0,
            lastSeq: index.lastSeq,
            skipped,
            accounts: 0,
            accountsMessage: '',
        };
    }

    let published = 0;
    let lastSeq = index.lastSeq;
    for (let offset = 0; offset < selected.length; offset += PUBLISH_BATCH) {
        const batch = selected.slice(offset, offset + PUBLISH_BATCH);
        const result = ctx.dataset.publish({
            key: BILLS_KEY,
            schema: BILLS_SCHEMA,
            mode: 'upsert',
            cursor: String(now),
            records: batch.map((item) => ({
                id: recordIdOf(item.billId),
                at: item.time,
                data: item,
            })),
        });
        published += result.accepted;
        lastSeq = result.lastSeq;
        if (result.rejected > 0) {
            log('w', `宿主拒绝了 ${result.rejected} 条（单条过大或 id 非法）`);
        }
    }

    for (const item of selected) {
        index.entries[String(item.billId)] = { rev: item.revision, time: item.time };
    }
    pruneIndex(index, now, SYNC_WINDOW_DAYS);
    index.lastSeq = lastSeq;
    writeJson(INDEX_FILE, index);

    log('i', `发布完成：拉取 ${raw.length} 条，变更 ${selected.length} 条，写入 ${published} 条`);

    // 账户清单是增强项：失败只记日志，不影响账单发布结果
    let accounts = 0;
    let accountsMessage = '';
    try {
        accounts = (await publishAccounts()).published;
        log('i', `账户清单已发布 ${accounts} 个`);
    } catch (error) {
        accountsMessage = messageOf(error);
        log('w', `账户清单发布失败：${accountsMessage}`);
    }

    const lastRun: LastRun = {
        at: now,
        pulled: raw.length,
        changed: selected.length,
        published,
        lastSeq,
        message: 'OK',
        accounts,
        accountsMessage,
    };
    writeJson(LAST_RUN_FILE, lastRun);
    return {
        pulled: raw.length,
        changed: selected.length,
        published,
        lastSeq,
        skipped,
        accounts,
        accountsMessage,
    };
}

/** 索引随窗口裁剪，避免无限增长；多留一天余量防止边界抖动 */
function pruneIndex(index: PublishIndex, now: number, windowDays: number): void {
    if (windowDays <= 0) return;
    const cutoff = now - (windowDays + 1) * 86_400_000;
    for (const key of Object.keys(index.entries)) {
        if (index.entries[key].time < cutoff) delete index.entries[key];
    }
}

function status(): ProviderStatus {
    const lastRun = readJson<LastRun | null>(LAST_RUN_FILE, null);
    const lines = readJson<LogLine[]>(LOG_FILE, []);
    let dataset: { recordCount: number; lastSeq: number } | null = null;
    let accountsDataset: { recordCount: number; lastSeq: number } | null = null;
    try {
        dataset = datasetInfo();
    } catch {
        // 读不到数据集信息不影响详情页其余内容
    }
    try {
        accountsDataset = datasetInfo(ACCOUNTS_KEY, ACCOUNTS_SCHEMA);
    } catch {
        // 同上
    }
    return {
        baseUrl: baseUrl(),
        lastRun,
        dataset,
        accountsDataset,
        logs: lines.slice(0, 8),
    };
}

// ---------------------------------------------------------------------------
// 契约实现
// ---------------------------------------------------------------------------

export function login(): LoginResult {
    // 没有凭据槽位，宿主通常不会调用；真被调用时如实说明
    return { type: 'failure', message: '本插件不需要登录，安装后在详情页点「立即发布」即可' };
}

export function logout(): void {
    // 无凭据可清
}

export function authState(): AuthState {
    return { state: 'loggedIn', accountName: '本机服务' };
}

export async function fetch(_date: string): Promise<FetchResult> {
    try {
        const outcome = await runPublish(false);
        if (outcome.published === 0) return [];
        return [{ metricKey: 'AA_PUBLISHED', value: outcome.published }];
    } catch (error) {
        const message = messageOf(error);
        log('e', message);
        const temporary = ctx.http.lastError() === 'timeout';
        return temporary
            ? { status: 'temporary', message }
            : { status: 'failure', message };
    }
}

export async function health(): Promise<PluginHealth> {
    if (await probe()) return { status: 'healthy' };
    return {
        status: 'degraded',
        message: '自动记账本地服务未响应（需同机运行并保持自动记账后台服务开启）',
    };
}

export function detailUi(): UiNode {
    return buildDetail(status());
}

export async function onAction(actionId: string): Promise<ActionResult> {
    if (actionId === 'publish-now') {
        try {
            const outcome = await runPublish(false);
            const accountsText = outcome.accounts > 0 ? `，账户 ${outcome.accounts} 个` : '';
            return {
                type: 'refreshUi',
                root: buildDetail({
                    ...status(),
                    toast: `已发布 ${outcome.published} 条（变更 ${outcome.changed}）${accountsText}`,
                }),
            };
        } catch (error) {
            const message = messageOf(error);
            log('e', message);
            return { type: 'refreshUi', root: buildDetail({ ...status(), toast: message }) };
        }
    }

    if (actionId === 'dry-run') {
        try {
            const outcome = await runPublish(true);
            return {
                type: 'showMessage',
                text:
                    `将发布 ${outcome.changed} 条（共拉取 ${outcome.pulled} 条` +
                    (outcome.skipped > 0 ? `，跳过脏数据 ${outcome.skipped} 条` : '') +
                    '）',
            };
        } catch (error) {
            return { type: 'showMessage', text: messageOf(error) };
        }
    }

    if (actionId === 'reset-index') {
        writeJson(INDEX_FILE, { version: 1, lastSeq: 0, entries: {} });
        log('w', '本地索引已清空，下一轮将全量重发');
        return {
            type: 'refreshUi',
            root: buildDetail({ ...status(), toast: '索引已清空，下一轮全量重发' }),
        };
    }

    return { type: 'noop' };
}
