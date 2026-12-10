/**
 * 详情页动作：同步入口、账户批量同步、问题账单修复 / 上游变更 / 已跳过。
 *
 * 入口层 `main.ts` 只负责插件生命周期与登录向导，这里处理「用户点了按钮之后」。
 */

import type { ActionResult } from '../types/plugin-contract.js';
import { createClient } from './eb-api.js';
import type { EbConfig } from './eb-api.js';
import {
    addSkipped,
    findLatestBill,
    findPending,
    loadState,
    removeChanged,
    resetState,
    saveState,
    syncAccounts,
    type Defaults,
} from './eb-sync.js';
import {
    applyModify,
    applyRepair,
    clearDraft,
    clearManualIgnores,
    loadDraft,
    restoreSkipped,
    saveDraft,
} from './eb-repair.js';
import type { RepairDraft } from './eb-repair.js';
import { CATEGORY_AUTO, buildRepairEditor, buildSkippedView } from './ui.js';

/** 入口层注入的依赖：动作层不直接读凭据，也不直接拼整页 UI。 */
export interface ActionDeps {
    readConfig(): EbConfig;
    readDefaults(): Defaults;
    /** 是否已配置地址与凭据 */
    configured: boolean;
    /** 刷新整页（含「问题账单」页签），可带一句 toast */
    refresh(toast?: string): ActionResult;
    /** 把异常翻译成可展示文案 */
    describe(error: unknown): string;
    /** 入口层的「一次动作跑一批」同步（含自动续登） */
    runSync(dryRun: boolean): Promise<ActionResult>;
}

function needConfig(deps: ActionDeps): ActionResult | null {
    if (deps.configured) return null;
    return { type: 'showMessage', text: '请先点「登录」配置地址与账号密码' };
}

/**
 * 尝试把「立即同步」交给宿主后台任务；宿主不支持时返回 null 回退。
 *
 * `ctx.task` 在 Kotlin 回退模式下会抛错或不存在，都按「不支持」处理。
 */
function tryStartHostTask(): { id: number } | null {
    const task = (
        ctx as unknown as {
            task?: { run?: (options: unknown) => { id: number } };
        }
    ).task;
    if (!task || typeof task.run !== 'function') return null;
    const state = loadState();
    try {
        return task.run({
            kind: 'sync-bills',
            title: '同步账单',
            total: state.datasetSeq > state.consumedSeq ? state.datasetSeq : undefined,
            unit: '条',
            budgetMs: 5_000,
        });
    } catch {
        return null;
    }
}

/**
 * 打开账单编辑器。
 *
 * - 待修复账单：新增/重推（`mode=repair`）；
 * - 上游已变账单：修改目标端交易（`mode=modify`）。
 *
 * 模式会写进草稿，picker 回填时沿用，避免「改了一半又变回另一种保存」。
 */
async function openEditor(
    deps: ActionDeps,
    billIdText: string | undefined,
    patch: Partial<RepairDraft> = {},
    notice?: string,
): Promise<ActionResult> {
    const billId = Number(billIdText);
    if (!Number.isFinite(billId) || billId <= 0) {
        return { type: 'showMessage', text: '账单标识无效' };
    }
    const missing = needConfig(deps);
    if (missing) return missing;

    const state = loadState();
    const previous = loadDraft();
    const mode: 'repair' | 'modify' =
        patch.mode ??
        (previous && previous.billId === billId ? previous.mode : undefined) ??
        (findPending(state, billId) ? 'repair' : 'modify');

    let bill;
    let reason: string;
    if (mode === 'repair') {
        const item = findPending(state, billId);
        if (!item) return { type: 'showMessage', text: '该账单已不在待修复列表' };
        bill = item.bill;
        reason = item.reason;
    } else {
        if (!state.changed[String(billId)]) {
            return { type: 'showMessage', text: '该账单已不在「上游已变」列表' };
        }
        const latest = findLatestBill(billId);
        if (!latest) return { type: 'showMessage', text: '上游已无此账单' };
        bill = latest;
        reason = '上游账单已更新';
    }

    try {
        const client = createClient(deps.readConfig());
        const accounts = await client.accounts();
        const categories = await client.categories();
        const base: RepairDraft =
            previous && previous.billId === billId ? previous : { billId };
        const draft: RepairDraft = { ...base, ...patch, billId, mode };
        saveDraft(draft);
        return {
            type: 'refreshUi',
            root: buildRepairEditor({
                bill,
                reason,
                accounts,
                categories,
                draft,
                notice,
                mode,
            }),
        };
    } catch (error) {
        return { type: 'showMessage', text: deps.describe(error) };
    }
}

/** 处理详情页动作；返回 null 表示不是本模块认识的动作。 */
export async function handleAction(
    actionId: string,
    value: string | undefined,
    deps: ActionDeps,
): Promise<ActionResult | null> {
    if (actionId === 'sync-now') {
        const missing = needConfig(deps);
        if (missing) return missing;
        const started = tryStartHostTask();
        if (started) {
            return deps.refresh(`已在后台开始同步（任务 #${started.id}），进度见右下角任务环`);
        }
        return deps.runSync(false);
    }
    if (actionId === 'sync-dry-run') return deps.runSync(true);
    if (actionId === 'retry-all') return deps.runSync(false);

    if (actionId === 'reset-cursor') {
        resetState();
        return deps.refresh('本地游标与映射已清空；下次同步会先从目标端核对再推送');
    }

    if (actionId === 'sync-accounts') {
        const missing = needConfig(deps);
        if (missing) return missing;
        try {
            const state = loadState();
            const client = createClient(deps.readConfig());
            const result = await syncAccounts(client, state);
            const parts = [
                result.mirrorAvailable
                    ? `账户清单 ${result.mirrored} 个`
                    : '未读取到账户清单（可在「数据共享」授权后补齐）',
                `扫描 ${result.scanned} 条账单`,
                `新建 ${result.created.length} 个账户`,
                `已存在 ${result.existed} 个`,
            ];
            if (result.merged > 0) parts.push(`同名账户已合并 ${result.merged} 个`);
            if (result.failed.length > 0) parts.push(`失败 ${result.failed.length} 个`);
            if (result.truncated) parts.push('数据过多，仅扫描前 1 万条');
            return deps.refresh(parts.join('，'));
        } catch (error) {
            return deps.refresh(`账户同步失败：${deps.describe(error)}`);
        }
    }

    if (actionId === 'repair-open') return openEditor(deps, value);
    if (actionId === 'change-open') return openEditor(deps, value, { mode: 'modify' });

    if (actionId === 'repair-account' || actionId === 'repair-destination' || actionId === 'repair-category') {
        const draft = loadDraft();
        if (!draft) return { type: 'showMessage', text: '请先选择一条账单' };
        const chosen = String(value ?? '').trim();
        if (!chosen) return { type: 'showMessage', text: '没有收到选择结果' };
        const patch: Partial<RepairDraft> = {};
        if (actionId === 'repair-account') patch.sourceAccountId = chosen;
        if (actionId === 'repair-destination') patch.destinationAccountId = chosen;
        if (actionId === 'repair-category') {
            patch.categoryId = chosen === CATEGORY_AUTO ? undefined : chosen;
        }
        // 模式沿用草稿里的值，picker 回填不会把「修改」切回「重推」
        return openEditor(deps, String(draft.billId), patch);
    }

    if (actionId === 'repair-save' || actionId === 'change-save') {
        const draft = loadDraft();
        if (!draft) return { type: 'showMessage', text: '编辑草稿已丢失，请重新选择账单' };
        const missing = needConfig(deps);
        if (missing) return missing;
        const mode: 'repair' | 'modify' =
            actionId === 'change-save' ? 'modify' : (draft.mode ?? 'repair');
        try {
            const state = loadState();
            const client = createClient(deps.readConfig());
            const outcome =
                mode === 'modify'
                    ? await applyModify(client, deps.readDefaults(), state, draft)
                    : await applyRepair(client, deps.readDefaults(), state, draft);
            if (!outcome.ok) {
                return openEditor(deps, String(draft.billId), { mode }, outcome.reason ?? '保存失败');
            }
            clearDraft();
            if (mode === 'modify') return deps.refresh('已把上游变更更新到目标端');
            return deps.refresh(
                outcome.skipped ? `该账单已跳过：${outcome.reason ?? '无需推送'}` : '已重推 1 条账单',
            );
        } catch (error) {
            return openEditor(deps, String(draft.billId), { mode }, deps.describe(error));
        }
    }

    if (actionId === 'repair-cancel') {
        clearDraft();
        return deps.refresh();
    }

    if (actionId === 'repair-ignore' || actionId === 'change-ignore') {
        const draft = loadDraft();
        if (!draft) return deps.refresh('没有正在编辑的账单');
        const state = loadState();
        if (actionId === 'change-ignore' || draft.mode === 'modify') {
            removeChanged(state, draft.billId);
            saveState(state);
            clearDraft();
            return deps.refresh(`已忽略账单 #${draft.billId} 的上游变更`);
        }
        const item = state.pending.find((row) => row.bill.billId === draft.billId);
        if (item) {
            state.pending = state.pending.filter((row) => row.bill.billId !== draft.billId);
            addSkipped(state, draft.billId, 'manual-ignore', item.reason || '用户忽略');
            saveState(state);
        }
        clearDraft();
        return deps.refresh(`账单 #${draft.billId} 已移入「已跳过」`);
    }

    if (actionId === 'skip-open') {
        const billId = Number(value);
        const state = loadState();
        const item = state.skipped.find((row) => row.billId === billId);
        if (!item) return deps.refresh('该账单已不在已跳过列表');
        return { type: 'refreshUi', root: buildSkippedView(item) };
    }

    if (actionId === 'skip-retry') {
        const billId = Number(value);
        const state = loadState();
        const result = restoreSkipped(state, billId);
        if (!result.ok) return deps.refresh(result.reason ?? '无法重新尝试');
        return openEditor(deps, String(billId));
    }

    if (actionId === 'skip-drop') {
        const billId = Number(value);
        const state = loadState();
        state.skipped = state.skipped.filter((row) => row.billId !== billId);
        saveState(state);
        return deps.refresh(`账单 #${billId} 已移出「已跳过」`);
    }

    if (actionId === 'clear-skipped') {
        const state = loadState();
        const removed = clearManualIgnores(state);
        return deps.refresh(removed > 0 ? `已清理 ${removed} 条手动忽略` : '没有可清理的手动忽略');
    }

    return null;
}
