/**
 * 同步编排：核对、重试、按游标推进、账户批量同步、宿主任务步进。
 *
 * 状态类型与持久化在 `eb-state.ts`，单条交易映射在 `eb-push.ts`，
 * 数据集读取在 `eb-dataset.ts`；本文件只负责「按什么顺序推进」。
 *
 * ## 坏单不阻塞
 *
 * 单笔失败写入 `pending`，游标（`consumedSeq`）**同一次 `saveState` 一起前进**，
 * 后续账单继续处理。下一轮先重试 pending，重试前按 `billId` 取数据集最新 revision。
 */

import type { BillDataV1 } from '../shared-src/bills/contract.js';
import { toSeconds } from '../shared-src/bills/mapping.js';
import type { EbConfig } from './eb-api.js';
import { createClient } from './eb-api.js';
import { findLatestBills, queryPage } from './eb-dataset.js';
import { buildPushContext, pushBill, type Defaults, type PushContext } from './eb-push.js';
import { reconcile, reconcileRecent } from './eb-reconcile.js';
import {
    MAX_PENDING,
    MAX_PENDING_ATTEMPTS,
    addSkipped,
    describe,
    keepOrExhaust,
    loadState,
    logLine,
    noteChanged,
    noteUnresolved,
    pruneBills,
    saveState,
    type PendingItem,
} from './eb-state.js';

/** 单轮最多推送笔数 */
export const MAX_PUSH_PER_RUN = 100;
/** 单轮最多翻页数 */
const MAX_PAGES = 10;
/** `pushBatch` 单批时间预算（毫秒）；后续接宿主 `taskStep` 时沿用同一实现 */
export const DEFAULT_BATCH_BUDGET_MS = 8000;

export interface SyncOutcome {
    pushed: number;
    skipped: number;
    changed: number;
    failed: number;
    pending: number;
    /** 还剩多少条没处理（约等于数据集总数 - 已处理游标） */
    remaining: number;
    dryRun: boolean;
    message: string;
    hasGap: boolean;
    /** 本轮因 pending 达到上限而停下 */
    pendingFull: boolean;
}

// ---------------------------------------------------------------------------
// 按游标推进
// ---------------------------------------------------------------------------

export interface BatchOptions {
    budgetMs?: number;
    maxPush?: number;
    maxPages?: number;
}

export interface BatchOutcome {
    cursor: number;
    pushed: number;
    skipped: number;
    changed: number;
    failed: number;
    hasGap: boolean;
    pendingFull: boolean;
    /** 没有更多可处理记录（或已因背压停下） */
    done: boolean;
}

/**
 * 按游标推进一批：读取 → 推送 → 失败落 pending 并继续。
 *
 * 后续接宿主任务 `taskStep` 时直接复用本函数（`cursor` 由插件落盘）。
 */
export async function pushBatch(
    push: PushContext,
    startSeq: number,
    options: BatchOptions = {},
): Promise<BatchOutcome> {
    const state = push.state;
    const budgetMs = options.budgetMs ?? DEFAULT_BATCH_BUDGET_MS;
    const maxPush = options.maxPush ?? MAX_PUSH_PER_RUN;
    const maxPages = options.maxPages ?? MAX_PAGES;
    const started = Date.now();
    const outcome: BatchOutcome = {
        cursor: startSeq,
        pushed: 0,
        skipped: 0,
        changed: 0,
        failed: 0,
        hasGap: false,
        pendingFull: false,
        done: false,
    };

    let afterSeq = startSeq;
    let pages = 0;
    pagesLoop: while (outcome.pushed < maxPush && pages < maxPages) {
        if (Date.now() - started >= budgetMs) break;
        pages++;
        const page = queryPage(afterSeq);
        if (page.lastSeq > 0) state.datasetSeq = page.lastSeq;
        if (page.hasGap && !outcome.hasGap) {
            outcome.hasGap = true;
            logLine(state, 'w', '数据集出现缺口（部分记录已被淘汰），已从最早可用记录继续');
            if (!push.dryRun) await reconcile(push.client, state);
            // 清空会保留 lastSeq，但没有 earliestSeq。只确认已经消失的区间，
            // 不能回退到 0，也不能跨过仍可消费的第一笔。
            if (page.earliestSeq == null && page.records.length === 0 && !page.hasMore) {
                afterSeq = Math.max(afterSeq, page.lastSeq);
                state.consumedSeq = afterSeq;
                outcome.done = true;
                break;
            }
            if (page.earliestSeq != null) {
                afterSeq = Math.max(afterSeq, page.earliestSeq - 1);
                state.consumedSeq = afterSeq;
            }
        }

        for (const record of page.records) {
            // 本页没消费完时不能采用 page.nextSeq，也不能把末页当成整轮完成。
            if (outcome.pushed >= maxPush || Date.now() - started >= budgetMs) break pagesLoop;
            if (state.pending.length >= MAX_PENDING) {
                // 背压：宁可本轮少推，也不静默丢单
                outcome.pendingFull = true;
                outcome.done = true;
                break;
            }
            const bill = record.data as BillDataV1;
            if (!bill || typeof bill.billId !== 'number') {
                outcome.skipped++;
                afterSeq = record.seq;
                state.consumedSeq = record.seq;
                continue;
            }

            const existing = state.bills[String(bill.billId)];
            if (existing) {
                if (existing.revision !== bill.revision) {
                    outcome.changed++;
                    if (!push.dryRun) {
                        // 记入「上游已变」，并把本地 revision 推到新值：
                        // 不推的话每轮同步都会重复计数，用户也无从知道哪条待处理。
                        noteChanged(state, bill.billId, bill.revision);
                        existing.revision = bill.revision;
                    }
                } else {
                    outcome.skipped++;
                }
                afterSeq = record.seq;
                state.consumedSeq = record.seq;
                continue;
            }

            const result = await pushBill(bill, push);
            state.consumedSeq = record.seq;
            afterSeq = record.seq;

            if (result.ok) {
                if (result.skipped) {
                    outcome.skipped++;
                    if (!push.dryRun) {
                        addSkipped(state, bill.billId, 'same-account', result.reason ?? '无需推送');
                        saveState(state);
                    }
                    logLine(state, 'i', `账单 ${bill.billId} 已跳过：${result.reason ?? '无需推送'}`);
                    continue;
                }
                outcome.pushed++;
                if (!push.dryRun) {
                    state.bills[String(bill.billId)] = {
                        revision: bill.revision,
                        transactionId: result.transactionId ?? '',
                        timeSec: result.timeSec ?? toSeconds(bill.time),
                    };
                    pruneBills(state);
                    // 失败点与批次结束必写；成功路径按 N 条间隔落盘
                    if (outcome.pushed % 10 === 0) saveState(state);
                }
                continue;
            }

            outcome.failed++;
            noteUnresolved(state, result.reason ?? '');
            logLine(state, 'e', `账单 ${bill.billId} 推送失败：${result.reason ?? '未知错误'}`);
            if (!push.dryRun) {
                const item: PendingItem = {
                    seq: record.seq,
                    revision: bill.revision,
                    bill,
                    reason: result.reason ?? '未知错误',
                    attempts: 1,
                };
                if (item.attempts >= MAX_PENDING_ATTEMPTS) {
                    addSkipped(state, bill.billId, 'retry-exhausted', item.reason);
                } else {
                    state.pending.push(item);
                }
                // pending 与游标在同一次落盘里，避免「游标前进了但没记住坏单」
                saveState(state);
            }
            // 坏单不阻塞后续记录
        }

        if (outcome.done) break;
        if (!page.hasMore) {
            outcome.done = true;
            break;
        }
        afterSeq = Math.max(afterSeq, page.nextSeq);
    }

    outcome.cursor = afterSeq;
    if (!push.dryRun) saveState(state);
    return outcome;
}

/** 先重试 pending：取数据集最新 revision，失败累计次数，达到上限转 skipped */
async function retryPending(
    push: PushContext,
    counters: { pushed: number; skipped: number; failed: number },
): Promise<void> {
    const state = push.state;
    if (state.pending.length === 0) return;

    let latest = new Map<number, BillDataV1>();
    try {
        latest = findLatestBills(new Set(state.pending.map((item) => item.bill.billId)));
    } catch (error) {
        logLine(state, 'w', `重试前读取数据集失败，沿用待修复快照：${describe(error)}`);
    }

    const kept: PendingItem[] = [];
    for (const item of state.pending) {
        if (counters.pushed >= MAX_PUSH_PER_RUN) {
            kept.push(item);
            continue;
        }
        if (state.bills[String(item.bill.billId)]) {
            // 核对可能已补回崩溃前成功的交易，不能再按 pending 重复新增。
            counters.skipped++;
            continue;
        }
        const bill = latest.get(item.bill.billId);
        if (!bill) {
            // 上游已无此账单：不写回旧快照，留给用户忽略
            item.reason = '上游已无此账单';
            kept.push(item);
            continue;
        }
        item.bill = bill;
        item.revision = bill.revision;

        const result = await pushBill(bill, push);
        if (result.ok) {
            if (result.skipped) {
                counters.skipped++;
                if (!push.dryRun) {
                    addSkipped(state, bill.billId, 'same-account', result.reason ?? '无需推送');
                }
                logLine(state, 'i', `账单 ${bill.billId} 已跳过：${result.reason ?? '无需推送'}`);
                continue;
            }
            if (!push.dryRun) {
                state.bills[String(bill.billId)] = {
                    revision: bill.revision,
                    transactionId: result.transactionId ?? '',
                    timeSec: result.timeSec ?? toSeconds(bill.time),
                };
            }
            counters.pushed++;
            // 与增量批次一样每 10 条落盘：把「已推送但未落盘」的崩溃窗口压到 ≤9 条
            if (!push.dryRun && counters.pushed % 10 === 0) saveState(state);
            continue;
        }
        counters.failed++;
        noteUnresolved(state, result.reason ?? '');
        keepOrExhaust(state, item, result.reason ?? '未知错误', kept);
        logLine(state, 'e', `账单 ${bill.billId} 重试失败：${result.reason ?? '未知错误'}`);
    }
    state.pending = kept;
}

// ---------------------------------------------------------------------------
// 一轮同步
// ---------------------------------------------------------------------------

export async function runSync(cfg: EbConfig, defaults: Defaults, dryRun: boolean): Promise<SyncOutcome> {
    const client = createClient(cfg);
    const state = loadState();
    const push = await buildPushContext(client, defaults, state, dryRun);

    const counters = { pushed: 0, skipped: 0, failed: 0 };
    let changed = 0;
    let hasGap = false;

    // 1. 状态文件缺失或首次运行：先从目标端重建映射，避免清数据后重复推送；
    //    已有映射也要回看最近几页，兜住「推送成功但未落盘就崩溃」的重复窗口
    if (!dryRun) {
        if (state.reconciledAt === 0) {
            const added = await reconcile(client, state);
            if (added > 0) logLine(state, 'i', `从 ezBookkeeping 重建了 ${added} 条已同步映射`);
        } else {
            const recovered = await reconcileRecent(client, state);
            if (recovered > 0) logLine(state, 'i', `补回 ${recovered} 条已推送但未落盘的账单`);
        }
    }

    state.unresolved = { accounts: [], categories: [] };

    // 2. 先重试 pending（取最新 revision）
    await retryPending(push, counters);

    // 3. 按游标增量推进（一次动作跑一批；批次之间让出给详情页调用）
    const batch = await pushBatch(push, state.consumedSeq, {
        maxPush: MAX_PUSH_PER_RUN - counters.pushed,
    });
    counters.pushed += batch.pushed;
    counters.skipped += batch.skipped;
    counters.failed += batch.failed;
    changed += batch.changed;
    hasGap = hasGap || batch.hasGap;
    const pendingFull = batch.pendingFull;

    // pending 达到上限时停止处理新记录，不淘汰旧项（背压由「失败转已跳过 / 全部忽略」解除）
    if (state.pending.length > MAX_PENDING) {
        state.pending = state.pending.slice(0, MAX_PENDING);
    }

    const failed = counters.failed;
    const message = failed > 0 ? `${failed} 笔待重试` : 'OK';
    const remaining = Math.max(0, state.datasetSeq - state.consumedSeq);
    state.lastRun = {
        at: Date.now(),
        pushed: counters.pushed,
        skipped: counters.skipped,
        changed,
        failed,
        message,
    };
    logLine(
        state,
        'i',
        `同步完成：推送 ${counters.pushed}，跳过 ${counters.skipped}，变更 ${changed}，失败 ${failed}`,
    );
    if (!dryRun) saveState(state);

    return {
        pushed: counters.pushed,
        skipped: counters.skipped,
        changed,
        failed,
        pending: state.pending.length,
        remaining,
        dryRun,
        message,
        hasGap,
        pendingFull,
    };
}

// ---------------------------------------------------------------------------
// 宿主任务步进（`ctx.task.run` + 插件导出 `taskStep`）
// ---------------------------------------------------------------------------

export interface TaskSyncOutcome {
    cursor: number;
    /** 已处理到哪（数据集 seq） */
    done: number;
    total: number;
    finished: boolean;
    message: string;
}

/**
 * 宿主任务的一步：每次只推进一批，批间释放插件线程。
 *
 * 首轮（游标为空）先做目标端核对与 pending 重试；后续批次只按游标增量推进。
 * 返回的 `cursor` 是本次透传值，权威游标已由 [pushBatch] 落盘。
 */
export async function runSyncTaskStep(
    cfg: EbConfig,
    defaults: Defaults,
    cursorText: string,
    budgetMs: number,
): Promise<TaskSyncOutcome> {
    const client = createClient(cfg);
    const state = loadState();
    const push = await buildPushContext(client, defaults, state, false);

    const first = !cursorText || cursorText === '0';
    if (first) {
        if (state.reconciledAt === 0) {
            await reconcile(client, state);
        } else {
            const recovered = await reconcileRecent(client, state);
            if (recovered > 0) logLine(state, 'i', `补回 ${recovered} 条已推送但未落盘的账单`);
        }
        state.unresolved = { accounts: [], categories: [] };
        await retryPending(push, { pushed: 0, skipped: 0, failed: 0 });
    }

    const batch = await pushBatch(push, state.consumedSeq, {
        budgetMs: budgetMs > 0 ? budgetMs : DEFAULT_BATCH_BUDGET_MS,
        maxPush: 50,
    });

    const total = state.datasetSeq;
    const reachedEnd = total > 0 && state.consumedSeq >= total;
    const finished = batch.done || reachedEnd || batch.pendingFull;
    let message = `已同步 ${state.consumedSeq} / ${total || '?'} 条`;
    if (batch.pendingFull) {
        message += `；待修复已达 ${state.pending.length} 条，先处理后再继续`;
    } else if (!finished) {
        message += `；本批推送 ${batch.pushed} 条`;
    }
    if (batch.failed > 0) {
        message += `；${batch.failed} 笔待修复`;
    }

    return {
        cursor: batch.cursor,
        done: state.consumedSeq,
        total,
        finished,
        message,
    };
}

// ---------------------------------------------------------------------------
// 兼容导出：调用方一直从 `eb-sync` 取这些符号
// ---------------------------------------------------------------------------

export { syncAccounts } from './eb-accounts.js';
export type { AccountSyncResult } from './eb-accounts.js';
export { reconcile } from './eb-reconcile.js';

export {
    MAX_PENDING,
    MAX_SKIPPED,
    MAX_PENDING_ATTEMPTS,
    MAX_CHANGED,
    loadState,
    saveState,
    resetState,
    logLine,
    findPending,
    addSkipped,
    removeSkipped,
    noteChanged,
    removeChanged,
} from './eb-state.js';
export type { SyncState, PendingItem, SkippedItem, SkipKind } from './eb-state.js';
export { DatasetNotGrantedError, DatasetMissingError } from './eb-dataset.js';
export { findLatestBill, findLatestBills, collectAccountNames } from './eb-dataset.js';
export { buildPushContext, buildTransaction, modifyBill, pushBill } from './eb-push.js';
export type { Defaults, PushOverride, PushContext } from './eb-push.js';
