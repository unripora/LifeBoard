/**
 * 问题账单的手动修复：编辑草稿、单条重推、已跳过的重新尝试。
 *
 * 只读写本地状态与数据集，网络调用统一走 [pushBill]，与自动同步共用同一套映射，
 * 避免「自动推送」和「手动修复」两条路径行为不一致。
 */

import type { BillDataV1 } from '../shared-src/bills/contract.js';
import { mapBillType, toSeconds } from '../shared-src/bills/mapping.js';
import type { EbClient } from './eb-api.js';
import {
    MAX_PENDING_ATTEMPTS,
    addSkipped,
    buildPushContext,
    findLatestBill,
    findPending,
    modifyBill,
    pushBill,
    removeChanged,
    removeSkipped,
    saveState,
    type Defaults,
    type PushOverride,
    type SyncState,
} from './eb-sync.js';

const DRAFT_FILE = 'repair-draft.json';

export interface RepairDraft extends PushOverride {
    billId: number;
    /** `repair`：未推送/已跳过 → 新增；`modify`：已同步但上游已变 → 修改 */
    mode?: 'repair' | 'modify';
}

export function loadDraft(): RepairDraft | null {
    try {
        const raw = ctx.files.read(DRAFT_FILE);
        if (!raw) return null;
        const parsed = JSON.parse(raw) as RepairDraft;
        if (typeof parsed.billId !== 'number') return null;
        return parsed;
    } catch {
        return null;
    }
}

export function saveDraft(draft: RepairDraft): void {
    ctx.files.write(DRAFT_FILE, JSON.stringify(draft));
}

export function clearDraft(): void {
    ctx.files.write(DRAFT_FILE, '');
}

export interface RepairOutcome {
    ok: boolean;
    skipped?: boolean;
    reason?: string;
}

/**
 * 校验编辑器草稿。
 *
 * - 修复（新增）必须指定账户；修改已存在交易时账户/分类都可以留空，
 *   留空表示沿用原值自动匹配；
 * - 转账若手动改了任一侧，就必须两侧都给且不相同。
 */
function validateDraft(bill: BillDataV1, draft: RepairDraft, mode: 'repair' | 'modify'): string | null {
    const mapping = mapBillType(bill.type);
    if (mapping.txType === 4) {
        const touched = Boolean(draft.sourceAccountId || draft.destinationAccountId);
        if (!touched && mode === 'modify') return null;
        if (!draft.sourceAccountId || !draft.destinationAccountId) {
            return '转账必须同时选择转出与转入账户';
        }
        if (draft.sourceAccountId === draft.destinationAccountId) {
            return '转出与转入账户不能相同';
        }
        return null;
    }
    if (mode === 'repair' && !draft.sourceAccountId) {
        return '请选择账户';
    }
    return null;
}

/** 校验并保存一条修复结果；失败时保留 pending，允许再次编辑 */
export async function applyRepair(
    client: EbClient,
    defaults: Defaults,
    state: SyncState,
    draft: RepairDraft,
): Promise<RepairOutcome> {
    const item = findPending(state, draft.billId);
    if (!item) return { ok: false, reason: '该账单已不在待修复列表' };
    // 目标端核对可能先于待修复列表落盘，已映射的账单不能再次新增。
    if (state.bills[String(draft.billId)]) {
        state.pending = state.pending.filter((row) => row.bill.billId !== draft.billId);
        saveState(state);
        return { ok: true, skipped: true, reason: '目标端已存在该账单' };
    }

    const invalid = validateDraft(item.bill, draft, 'repair');
    if (invalid) return { ok: false, reason: invalid };
    // 分类允许留空：编辑器里的「自动分类」哨兵会清掉 categoryId，
    // 此时交给 pushBill 按账单 cateName 解析（与自动同步同一套规则）。

    const push = await buildPushContext(client, defaults, state, false);
    const result = await pushBill(item.bill, push, draft);
    if (!result.ok) {
        item.attempts += 1;
        item.reason = result.reason ?? '未知错误';
        if (item.attempts >= MAX_PENDING_ATTEMPTS) {
            state.pending = state.pending.filter((row) => row.bill.billId !== draft.billId);
            addSkipped(state, draft.billId, 'retry-exhausted', item.reason);
        }
        saveState(state);
        return { ok: false, reason: item.reason };
    }
    if (result.skipped) {
        state.pending = state.pending.filter((row) => row.bill.billId !== draft.billId);
        addSkipped(state, draft.billId, 'same-account', result.reason ?? '无需推送');
        saveState(state);
        return { ok: true, skipped: true, reason: result.reason };
    }

    state.bills[String(draft.billId)] = {
        revision: item.bill.revision,
        transactionId: result.transactionId ?? '',
        timeSec: result.timeSec ?? toSeconds(item.bill.time),
    };
    state.pending = state.pending.filter((row) => row.bill.billId !== draft.billId);
    saveState(state);
    return { ok: true };
}

/**
 * 把「上游已变」的账单改到目标端（`transactions/modify.json`）。
 *
 * 使用数据集里的最新 revision 重建 body；成功后移除 changed 记录。
 * 目标端交易 id 来自本地映射（reconcile 或首次推送时写入）。
 */
export async function applyModify(
    client: EbClient,
    defaults: Defaults,
    state: SyncState,
    draft: RepairDraft,
): Promise<RepairOutcome> {
    const key = String(draft.billId);
    const entry = state.changed[key];
    const mapped = state.bills[key];
    if (!entry || !mapped) return { ok: false, reason: '该账单已不在「上游已变」列表' };
    if (!mapped.transactionId) {
        return { ok: false, reason: '缺少目标端交易 id，请先执行一次「重建本地游标」核对' };
    }

    const bill = findLatestBill(draft.billId);
    if (!bill) return { ok: false, reason: '上游已无此账单' };

    const invalid = validateDraft(bill, draft, 'modify');
    if (invalid) return { ok: false, reason: invalid };

    const push = await buildPushContext(client, defaults, state, false);
    const result = await modifyBill(bill, push, mapped.transactionId, draft);
    if (!result.ok || result.skipped) {
        return { ok: false, skipped: result.skipped, reason: result.reason ?? '修改失败' };
    }

    state.bills[key] = {
        revision: bill.revision,
        transactionId: mapped.transactionId,
        timeSec: result.timeSec ?? toSeconds(bill.time),
    };
    removeChanged(state, draft.billId);
    saveState(state);
    return { ok: true };
}

/** 把「已跳过」移回待修复，账单取数据集最新 revision */
export function restoreSkipped(state: SyncState, billId: number): { ok: boolean; reason?: string; bill?: BillDataV1 } {
    const removed = removeSkipped(state, billId);
    if (!removed) return { ok: false, reason: '该账单已不在已跳过列表' };
    if (state.bills[String(billId)]) {
        saveState(state);
        return { ok: false, reason: '目标端已存在该账单，无需重推' };
    }
    if (findPending(state, billId)) {
        saveState(state);
        return { ok: true };
    }
    const bill = findLatestBill(billId);
    if (!bill) {
        addSkipped(state, billId, 'upstream-missing', '上游已无此账单');
        saveState(state);
        return { ok: false, reason: '上游已无此账单' };
    }
    state.pending.push({
        seq: 0,
        revision: bill.revision,
        bill,
        reason: removed.reason,
        attempts: 0,
    });
    saveState(state);
    return { ok: true, bill };
}

/** 清理「已跳过」里由用户手动忽略的条目 */
export function clearManualIgnores(state: SyncState): number {
    const before = state.skipped.length;
    state.skipped = state.skipped.filter((item) => item.kind !== 'manual-ignore');
    const removed = before - state.skipped.length;
    if (removed > 0) saveState(state);
    return removed;
}
