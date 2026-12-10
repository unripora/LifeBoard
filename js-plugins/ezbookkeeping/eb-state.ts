/**
 * 同步状态：游标、映射、待修复 / 已跳过 / 上游已变，以及本地状态文件读写。
 *
 * 这里只做「状态本身」的维护，不碰网络与交易映射；推进逻辑在 `eb-sync.ts`，
 * 单条推送在 `eb-push.ts`，数据集读取在 `eb-dataset.ts`。
 */

import type { BillDataV1 } from '../shared-src/bills/contract.js';

export const STATE_FILE = 'sync-state.json';
export const STATE_VERSION = 2;
/** pending 上限：达到后停止处理新记录（背压），不淘汰旧项 */
export const MAX_PENDING = 200;
/** skipped 上限：只影响展示，超出丢最旧 */
export const MAX_SKIPPED = 50;
/** 同一单失败达到该次数后自动转「已跳过（可恢复）」 */
export const MAX_PENDING_ATTEMPTS = 3;
/** 「上游已变」列表上限 */
export const MAX_CHANGED = 50;
/** 本地映射上限，超出按时间淘汰（与 provider maxRecords 对齐，覆盖多年账单） */
export const MAX_BILL_MAP = 20000;

interface BillMapEntry {
    revision: string;
    transactionId: string;
    timeSec: number;
}

export interface PendingItem {
    seq: number;
    revision: string;
    bill: BillDataV1;
    reason: string;
    /** 已失败次数；达到 [MAX_PENDING_ATTEMPTS] 自动转 skipped */
    attempts: number;
}

export type SkipKind =
    | 'same-account'
    | 'manual-ignore'
    | 'retry-exhausted'
    | 'upstream-missing'
    | 'unsupported';

export interface SkippedItem {
    billId: number;
    kind: SkipKind;
    reason: string;
    at: number;
}

export interface SyncState {
    version: number;
    consumedSeq: number;
    /** 数据集当前最大 seq；用于展示「已处理 / 总数」 */
    datasetSeq: number;
    reconciledAt: number;
    bills: Record<string, BillMapEntry>;
    pending: PendingItem[];
    skipped: SkippedItem[];
    /** 已同步但上游 revision 变了的账单；billId → 新 revision */
    changed: Record<string, { revision: string; at: number }>;
    unresolved: { accounts: string[]; categories: string[] };
    /** 账户批量同步结果：账户名 → 目标端 id */
    accountNames?: Record<string, string>;
    scannedAt?: number;
    lastRun: {
        at: number;
        pushed: number;
        skipped: number;
        changed: number;
        failed: number;
        message: string;
    };
    logs: Array<{ at: number; level: string; text: string }>;
}

function emptyState(): SyncState {
    return {
        version: STATE_VERSION,
        consumedSeq: 0,
        datasetSeq: 0,
        reconciledAt: 0,
        bills: {},
        pending: [],
        skipped: [],
        changed: {},
        unresolved: { accounts: [], categories: [] },
        lastRun: { at: 0, pushed: 0, skipped: 0, changed: 0, failed: 0, message: '' },
        logs: [],
    };
}

export function loadState(): SyncState {
    try {
        const text = ctx.files.read(STATE_FILE);
        if (!text) return emptyState();
        const parsed = JSON.parse(text) as Partial<SyncState>;
        const base = emptyState();
        return {
            ...base,
            ...parsed,
            version: STATE_VERSION,
            bills: parsed.bills ?? {},
            // 老状态没有 attempts/skipped/changed：就地升级，不丢 pending
            pending: (parsed.pending ?? []).map((item) => ({
                ...item,
                attempts: typeof item.attempts === 'number' ? item.attempts : 0,
            })),
            skipped: parsed.skipped ?? [],
            changed: parsed.changed ?? {},
            unresolved: parsed.unresolved ?? base.unresolved,
            lastRun: parsed.lastRun ?? base.lastRun,
            logs: parsed.logs ?? [],
        };
    } catch {
        // 状态损坏时按「从未同步」处理；reconcile 会从目标端补回映射
        return emptyState();
    }
}

export function saveState(state: SyncState): void {
    const started = Date.now();
    const text = JSON.stringify(state);
    ctx.files.write(STATE_FILE, text);
    // P0.2 验收线：万条量级一次落盘应 < 50ms；超线在详情页日志留痕，便于真机判断是否需要分片
    const cost = Date.now() - started;
    if (cost >= 50) {
        logLine(state, 'w', `状态落盘耗时 ${cost}ms（${Math.round(text.length / 1024)}KB），超过 50ms 验收线`);
    }
}

export function resetState(): void {
    saveState(emptyState());
}

export function logLine(state: SyncState, level: 'i' | 'w' | 'e', text: string): void {
    state.logs.unshift({ at: Date.now(), level, text });
    state.logs = state.logs.slice(0, 30);
    try {
        if (level === 'e') ctx.log.e('ezbookkeeping', text);
        else if (level === 'w') ctx.log.w('ezbookkeeping', text);
        else ctx.log.i('ezbookkeeping', text);
    } catch {
        // 日志失败不影响同步
    }
}

export function describe(error: unknown): string {
    if (error && typeof error === 'object' && 'message' in error) {
        return String((error as { message: unknown }).message);
    }
    return String(error);
}

export function findPending(state: SyncState, billId: number): PendingItem | null {
    return state.pending.find((item) => item.bill.billId === billId) ?? null;
}

export function addSkipped(state: SyncState, billId: number, kind: SkipKind, reason: string): void {
    state.skipped = state.skipped.filter((item) => item.billId !== billId);
    state.skipped.unshift({ billId, kind, reason, at: Date.now() });
    if (state.skipped.length > MAX_SKIPPED) {
        state.skipped = state.skipped.slice(0, MAX_SKIPPED);
    }
}

export function removeSkipped(state: SyncState, billId: number): SkippedItem | null {
    const index = state.skipped.findIndex((item) => item.billId === billId);
    if (index < 0) return null;
    return state.skipped.splice(index, 1)[0];
}

/** 记录一条「已同步但上游已变」；超出上限丢最旧 */
export function noteChanged(state: SyncState, billId: number, revision: string): void {
    state.changed[String(billId)] = { revision, at: Date.now() };
    const keys = Object.keys(state.changed);
    if (keys.length <= MAX_CHANGED) return;
    const ordered = keys
        .map((key) => ({ key, at: state.changed[key].at }))
        .sort((a, b) => a.at - b.at);
    for (const item of ordered.slice(0, keys.length - MAX_CHANGED)) {
        delete state.changed[item.key];
    }
}

export function removeChanged(state: SyncState, billId: number): boolean {
    const key = String(billId);
    if (!(key in state.changed)) return false;
    delete state.changed[key];
    return true;
}

/** 失败一次：累计次数，达到上限转 skipped，否则留在 pending */
export function keepOrExhaust(
    state: SyncState,
    item: PendingItem,
    reason: string,
    bucket: PendingItem[],
): void {
    item.attempts += 1;
    item.reason = reason;
    if (item.attempts >= MAX_PENDING_ATTEMPTS) {
        addSkipped(state, item.bill.billId, 'retry-exhausted', reason);
        logLine(state, 'w', `账单 ${item.bill.billId} 连续失败 ${item.attempts} 次，已转入「已跳过」`);
        return;
    }
    bucket.push(item);
}

export function noteUnresolved(state: SyncState, reason: string): void {
    const account = /账户/.test(reason);
    const target = account ? state.unresolved.accounts : state.unresolved.categories;
    if (!target.includes(reason) && target.length < 20) target.push(reason);
}

export function pruneBills(state: SyncState): void {
    const keys = Object.keys(state.bills);
    if (keys.length <= MAX_BILL_MAP) return;
    const ordered = keys
        .map((key) => ({ key, time: state.bills[key].timeSec }))
        .sort((a, b) => a.time - b.time);
    const drop = ordered.slice(0, keys.length - MAX_BILL_MAP + Math.floor(MAX_BILL_MAP / 10));
    for (const item of drop) delete state.bills[item.key];
}
