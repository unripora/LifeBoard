/**
 * 目标端核对：从 ezBookkeeping 的交易备注（`#aa:` 标记）补回本地映射。
 *
 * 两个用途：
 * 1. 首次同步 / 状态丢失：全量回看，避免清数据后重复推送；
 * 2. 每次同步：回看最近一页，兜住「推送成功但状态未落盘就崩溃」的重复窗口（P0.3）。
 */

import { parseBillMarker, toSeconds } from '../shared-src/bills/mapping.js';
import type { EbClient } from './eb-api.js';
import { findLatestBills } from './eb-dataset.js';
import { describe, logLine, saveState, type SyncState } from './eb-state.js';

/** 全量核对最多回看多少页（每页 50 条） */
const RECONCILE_PAGES = 100;
/** 每轮同步回看最近多少页：窗口由「批次内每 10 条落盘」限制，50 条足够 */
const RECENT_RECONCILE_PAGES = 1;

/**
 * 把目标端已有、本地缺失的映射补进来，返回补回的 billId 列表。
 *
 * 回填 revision 很关键：只补 id 不补 revision，下次消费到同一条会因
 * `revision` 不一致被误判成「上游已变」，用户会看到一条并不存在的变更。
 */
async function absorb(client: EbClient, state: SyncState, pages: number): Promise<number[]> {
    const added: number[] = [];
    let page = 0;
    while (page < pages) {
        const { items, hasMore } = await client.recentTransactions(page, 50);
        for (const item of items) {
            const billId = parseBillMarker(item.comment);
            if (billId === null) continue;
            const key = String(billId);
            if (state.bills[key]) continue;
            state.bills[key] = {
                revision: '',
                transactionId: item.id,
                timeSec: toSeconds(item.time),
            };
            added.push(billId);
        }
        if (!hasMore) break;
        page++;
    }
    if (added.length > 0) {
        try {
            const latest = findLatestBills(new Set(added));
            for (const billId of added) {
                const bill = latest.get(billId);
                if (bill) state.bills[String(billId)].revision = bill.revision;
            }
        } catch (error) {
            logLine(state, 'w', `补回映射后读取数据集失败：${describe(error)}`);
        }
    }
    return added;
}

/**
 * 从目标端重建映射（首次同步 / 状态丢失时全量回看）。
 *
 * 早先固定只回看 10 页（500 条），真实数据量更大时会漏，导致重复推送。
 * 现在按页翻到没有更多为止，最多 [RECONCILE_PAGES] 页；再超出依
 * 目标端 `#aa:` 去重兜底。
 */
export async function reconcile(client: EbClient, state: SyncState): Promise<number> {
    const added = await absorb(client, state, RECONCILE_PAGES);
    state.reconciledAt = Date.now();
    saveState(state);
    return added.length;
}

/**
 * 每轮同步开始时补看最近几页，覆盖「推送成功但状态未落盘就崩溃」的重复窗口。
 *
 * 不依赖 `reconciledAt`：全量核对只做一次，但崩溃可能发生在任何一次同步，
 * 所以每轮都要兜最近一批。
 */
export async function reconcileRecent(client: EbClient, state: SyncState): Promise<number> {
    const added = await absorb(client, state, RECENT_RECONCILE_PAGES);
    if (added.length > 0) saveState(state);
    return added.length;
}
