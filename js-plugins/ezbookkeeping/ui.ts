/**
 * consumer 详情页与顶栏：只读本地状态，不发网络请求。
 */

import type { HeaderCard, PickerCandidate, UiNode } from '../types/plugin-contract.js';
import type { BillDataV1 } from '../shared-src/bills/contract.js';
import {
    destinationAccountName,
    mapBillType,
    sourceAccountName,
    splitCategory,
} from '../shared-src/bills/mapping.js';
import type { EbAccount, EbCategory, EbCategoryType } from './eb-api.js';
import type { PendingItem, SkippedItem, SyncState } from './eb-sync.js';
import type { RepairDraft } from './eb-repair.js';

export interface ConsumerStatus {
    configured: boolean;
    baseUrl: string;
    lastRun: {
        at: number;
        pushed: number;
        skipped: number;
        changed: number;
        failed: number;
        message: string;
    } | null;
    pending: number;
    skipped: number;
    /** 已同步但上游 revision 变了 */
    changed: number;
    /** 已处理到的数据集游标 / 数据集当前最大游标；用于展示同步进度 */
    consumedSeq: number;
    datasetSeq: number;
    unresolved: { accounts: string[]; categories: string[] };
    /** 账户批量同步统计 */
    accountSync: { scannedAt: number; accounts: number } | null;
    logs: Array<{ at: number; level: string; text: string }>;
    toast?: string;
}

function formatTime(ms: number): string {
    if (!ms) return '—';
    const d = new Date(ms);
    const pad = (v: number) => (v < 10 ? `0${v}` : String(v));
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(
        d.getMinutes(),
    )}`;
}

export function buildDetail(status: ConsumerStatus): UiNode {
    const run = status.lastRun;
    const children: UiNode[] = [];

    if (status.toast) {
        children.push({ type: 'text', body: status.toast, tone: 'warn', card: false });
    }

    children.push({
        type: 'statusCard',
        label: 'ezBookkeeping',
        value: status.configured ? '已配置' : '未配置',
        tone: status.configured ? 'ok' : 'warn',
        detail: status.configured
            ? status.baseUrl
            : '请在下方点「配置连接」，填写地址与账号密码（也可用 API Token）',
    });

    if (!status.configured) {
        children.push({
            type: 'text',
            body: '请点页面顶部的「登录」填写 ezBookkeeping 地址与账号密码；Token 过期会自动续登，留空 Token 即可。',
            tone: 'neutral',
            card: false,
        });
    }

    // 同步状态卡：详情页与主界面页签渲染同一棵子树，所以所有状态在这里给全，
    // 不等配置完才出现——否则用户先加到页签时只会看到一张空白卡
    const remaining = Math.max(0, status.datasetSeq - status.consumedSeq);
    const syncChildren: UiNode[] = [
        {
            type: 'keyValue',
            entries: [
                {
                    key: '连接',
                    value: status.configured ? status.baseUrl : '未配置',
                    tone: status.configured ? 'ok' : 'warn',
                },
                {
                    key: '同步进度',
                    value:
                        status.datasetSeq > 0
                            ? `已同步 ${status.consumedSeq} / ${status.datasetSeq} 条，剩余 ${remaining}`
                            : '尚未读取数据集',
                },
                { key: '上次同步', value: run ? formatTime(run.at) : '尚未同步' },
                { key: '推送 / 跳过 / 变更', value: run ? `${run.pushed} / ${run.skipped} / ${run.changed}` : '—' },
                {
                    key: '失败',
                    value: run ? String(run.failed) : '0',
                    tone: run && run.failed > 0 ? 'warn' : 'neutral',
                },
                { key: '待修复', value: `${status.pending} 笔`, tone: status.pending > 0 ? 'warn' : 'neutral' },
                { key: '已跳过', value: `${status.skipped} 笔` },
                { key: '上游已变', value: `${status.changed} 笔`, tone: status.changed > 0 ? 'warn' : 'neutral' },
                {
                    key: '账户同步',
                    value: status.accountSync
                        ? `已扫描 ${status.accountSync.accounts} 个账户 · ${formatTime(status.accountSync.scannedAt)}`
                        : '尚未执行',
                },
            ],
        },
        // 进度环：一眼看出「已推多少 / 还剩多少」，避免误以为一直卡在同一批
        ...(status.datasetSeq > 0
            ? [
                  {
                      type: 'chart' as const,
                      chart: {
                          kind: 'progressRing' as const,
                          fraction: Math.min(1, status.consumedSeq / status.datasetSeq),
                          centerText: `${Math.round(
                              Math.min(1, status.consumedSeq / status.datasetSeq) * 100,
                          )}%`,
                          subtitle: `已同步 ${status.consumedSeq} / ${status.datasetSeq} 条，剩余 ${remaining}`,
                      },
                  },
              ]
            : []),
        {
            type: 'row',
            children: [
                { type: 'button', label: '立即同步', actionId: 'sync-now', primary: true },
                { type: 'button', label: '打开 ezBookkeeping', launch: 'surface' },
            ],
        },
    ];
    if (!status.configured) {
        syncChildren.unshift({
            type: 'text',
            card: false,
            tone: 'warn',
            body: '尚未配置地址与账号密码：请回插件详情页点「登录」，配置完成后这里会自动有数据。',
        });
    }

    children.push({
        type: 'column',
        card: true,
        title: '同步状态',
        widget: { id: 'eb-sync-status', title: '同步状态', size: 'large' },
        children: syncChildren,
    });

    children.push({
        type: 'row',
        children: [
            { type: 'button', label: '预览', actionId: 'sync-dry-run' },
            { type: 'button', label: '同步账户', actionId: 'sync-accounts' },
        ],
    });

    const unresolved = [...status.unresolved.accounts, ...status.unresolved.categories];
    if (unresolved.length > 0) {
        children.push({
            type: 'collapsible',
            title: '未匹配项（这些账单暂不会推送）',
            summary: `${unresolved.length} 项`,
            collapsed: false,
            children: [
                {
                    type: 'text',
                    card: false,
                    body: unresolved.join('\n'),
                },
            ],
        });
    }

    children.push({
        type: 'button',
        label: '重建本地游标',
        actionId: 'reset-cursor',
    });

    children.push({
        type: 'text',
        body:
            '同步只读取自动记账发布的数据集（需在「设置 → 数据共享」授权）。' +
            '自动记账数据源插件只在手机端发布；桌面端可以配置、浏览与手动记账。',
        tone: 'neutral',
        card: false,
    });

    if (status.logs.length > 0) {
        children.push({
            type: 'collapsible',
            title: '最近日志',
            collapsed: true,
            summary: `${status.logs.length} 条`,
            children: [
                {
                    type: 'text',
                    card: false,
                    body: status.logs
                        .map((line) => `${formatTime(line.at)} [${line.level}] ${line.text}`)
                        .join('\n'),
                },
            ],
        });
    }

    return { type: 'column', children };
}

// ---------------------------------------------------------------------------
// 问题账单（待修复 / 已跳过）与单条修复编辑器
// ---------------------------------------------------------------------------

/** 分类候选里的「自动」哨兵：交给原有映射按账单 cateName 解析 */
export const CATEGORY_AUTO = '__auto__';

function moneyText(bill: BillDataV1): string {
    return `¥${Number(bill.money ?? 0).toFixed(2)}`;
}

function billSummary(bill: BillDataV1, reason?: string): string {
    const name = bill.shopName || bill.shopItem || '（无商户）';
    const tail = reason ? ` · ${reason}` : '';
    return `#${bill.billId} ${moneyText(bill)} ${name}${tail}`;
}

/** 详情页根节点：固定「插件」页签，有问题账单时追加「问题账单」页签 */
export function buildRoot(status: ConsumerStatus, state: SyncState): UiNode {
    const detail = buildDetail(status);
    const plugin: UiNode =
        detail.type === 'column' ? { ...detail, title: '插件' } : detail;
    const tabs: UiNode[] = [plugin];
    const changed = Object.keys(state.changed ?? {}).length;
    if (state.pending.length > 0 || state.skipped.length > 0 || changed > 0) {
        tabs.push(buildIssueTab(state));
    }
    return { type: 'tabs', children: tabs };
}

function issueList(
    items: Array<{ billId: number; text: string }>,
    actionId: string,
    emptyHint: string,
): UiNode {
    const shown = items.slice(0, 50);
    return {
        type: 'list',
        emptyHint,
        items: shown.map((item) => [{ type: 'text', card: false, body: item.text }]),
        itemActionId: actionId,
        itemPayloads: shown.map((item) => String(item.billId)),
    };
}

export function buildIssueTab(state: SyncState): UiNode {
    const pendingItems = state.pending.map((item: PendingItem) => ({
        billId: item.bill.billId,
        text: billSummary(item.bill, item.reason),
    }));
    const skippedItems = state.skipped.map((item: SkippedItem) => ({
        billId: item.billId,
        text: `#${item.billId} · ${item.reason}`,
    }));
    const changedItems = Object.entries(state.changed ?? {}).map(([billId, entry]) => ({
        billId: Number(billId),
        text: `#${billId} · 上游已更新（${entry.revision.slice(0, 8)}）`,
    }));

    const children: UiNode[] = [
        {
            type: 'text',
            title: '问题账单',
            body:
                `待修复 ${pendingItems.length} 条，已跳过 ${skippedItems.length} 条，` +
                `上游已变 ${changedItems.length} 条。待修复可逐条指定账户/分类后重推；` +
                `上游已变会把最新内容改到目标端。`,
            card: true,
        },
    ];

    children.push({
        type: 'collapsible',
        title: `待修复（${pendingItems.length}）`,
        summary: pendingItems.length ? '点击一条开始修复' : '没有待修复账单',
        collapsed: pendingItems.length === 0,
        children: [
            issueList(pendingItems, 'repair-open', '没有待修复账单'),
            {
                type: 'row',
                children: [
                    { type: 'button', label: '全部重试', actionId: 'retry-all', primary: true },
                    { type: 'button', label: '清理已忽略', actionId: 'clear-skipped' },
                ],
            },
        ],
    });

    children.push({
        type: 'collapsible',
        title: `已跳过（${skippedItems.length}）`,
        summary: skippedItems.length ? '规则性跳过，可重新尝试' : '没有已跳过账单',
        collapsed: skippedItems.length === 0,
        children: [issueList(skippedItems, 'skip-open', '没有已跳过账单')],
    });

    children.push({
        type: 'collapsible',
        title: `上游已变（${changedItems.length}）`,
        summary: changedItems.length ? '点击一条把最新内容改到目标端' : '没有待更新的已同步账单',
        collapsed: changedItems.length === 0,
        children: [issueList(changedItems, 'change-open', '没有待更新的已同步账单')],
    });

    return { type: 'column', title: '问题账单', children };
}

function categoryCandidates(categories: EbCategory[], type: EbCategoryType): PickerCandidate[] {
    const out: PickerCandidate[] = [];
    for (const top of categories) {
        if (top.type !== type) continue;
        for (const child of top.children) {
            out.push({
                id: child.id,
                label: `${top.name} / ${child.name}`,
                detail: `#${child.id}`,
            });
        }
    }
    return out;
}

export interface RepairEditorArgs {
    bill: BillDataV1;
    reason: string;
    accounts: EbAccount[];
    categories: EbCategory[];
    draft: RepairDraft;
    /** 重推失败等一次性提示 */
    notice?: string;
    /** `repair` 新增/重推；`modify` 修改已同步交易 */
    mode?: 'repair' | 'modify';
}

/** 单条修复编辑器：账户/转入/分类选择 + 保存/取消/忽略 */
export function buildRepairEditor(args: RepairEditorArgs): UiNode {
    const { bill, reason, accounts, categories, draft } = args;
    const mode = args.mode ?? draft.mode ?? 'repair';
    const mapping = mapBillType(bill.type);
    const isTransfer = mapping.txType === 4;
    const catType: EbCategoryType = isTransfer ? 3 : mapping.categoryType;

    const accountCandidates: PickerCandidate[] = accounts.map((account) => ({
        id: account.id,
        label: account.hidden ? `${account.name}（已隐藏）` : account.name,
        detail: `#${account.id}`,
        tone: account.hidden ? 'warn' : undefined,
        disabled: account.hidden,
    }));

    const categoryList: PickerCandidate[] = [
        { id: CATEGORY_AUTO, label: '自动分类（按账单分类名）' },
        ...categoryCandidates(categories, catType),
    ];

    const original = splitCategory(bill.cateName);
    const categoryName = original.child
        ? `${original.parent} / ${original.child}`
        : original.parent || '（无）';

    const children: UiNode[] = [
        {
            type: 'row',
            children: [{ type: 'button', label: '返回问题账单', actionId: 'repair-cancel' }],
        },
        ...(args.notice
            ? [{ type: 'text' as const, body: args.notice, tone: 'error' as const, card: false }]
            : []),
        {
            type: 'text',
            title:
                mode === 'modify'
                    ? `更新已同步账单 #${bill.billId}`
                    : `修复账单 #${bill.billId}`,
            body:
                mode === 'modify'
                    ? '保存后会把数据集里的最新内容改到目标端；账户/分类留空表示沿用自动匹配。'
                    : '保存后只重推这一条；失败原因会更新，可再次编辑。',
            card: true,
        },
        {
            type: 'keyValue',
            entries: [
                { key: '时间', value: formatTime(bill.time) },
                { key: '金额', value: moneyText(bill) },
                { key: '商户', value: bill.shopName || bill.shopItem || '（无）' },
                { key: '原账户', value: sourceAccountName(bill) || '（无）' },
                ...(isTransfer
                    ? [{ key: '原转入账户', value: destinationAccountName(bill) || '（无）' }]
                    : []),
                { key: '原分类', value: categoryName },
                {
                    key: mode === 'modify' ? '变更' : '失败原因',
                    value: reason || '未知错误',
                    tone: mode === 'modify' ? ('neutral' as const) : ('warn' as const),
                },
            ],
        },
        {
            type: 'picker',
            actionId: 'repair-account',
            title: isTransfer ? '转出账户' : '账户',
            candidates: accountCandidates,
            selectedIds: draft.sourceAccountId ? [draft.sourceAccountId] : [],
            emptyHint: '目标端还没有账户，请先执行「同步账户」',
        },
        ...(isTransfer
            ? [
                  {
                      type: 'picker' as const,
                      actionId: 'repair-destination',
                      title: '转入账户',
                      candidates: accountCandidates,
                      selectedIds: draft.destinationAccountId ? [draft.destinationAccountId] : [],
                      emptyHint: '目标端还没有账户，请先执行「同步账户」',
                  },
              ]
            : []),
        {
            type: 'picker',
            actionId: 'repair-category',
            title: '分类',
            candidates: categoryList,
            selectedIds: [draft.categoryId ?? CATEGORY_AUTO],
            emptyHint: '该类型下没有二级分类，可先保留「自动分类」',
        },
        {
            type: 'row',
            children: [
                {
                    type: 'button',
                    label: mode === 'modify' ? '保存并更新' : '保存并重推',
                    actionId: mode === 'modify' ? 'change-save' : 'repair-save',
                    primary: true,
                },
                { type: 'button', label: '取消', actionId: 'repair-cancel' },
                {
                    type: 'button',
                    label: mode === 'modify' ? '忽略变更' : '忽略此单',
                    actionId: mode === 'modify' ? 'change-ignore' : 'repair-ignore',
                },
            ],
        },
    ];
    return { type: 'column', children };
}

/** 已跳过项的详情：重新尝试 / 移出列表 */
export function buildSkippedView(item: SkippedItem): UiNode {
    return {
        type: 'column',
        children: [
            {
                type: 'text',
                title: `已跳过账单 #${item.billId}`,
                body: item.reason,
                card: true,
            },
            {
                type: 'row',
                children: [
                    {
                        type: 'button',
                        label: '重新尝试',
                        actionId: 'skip-retry',
                        payload: String(item.billId),
                        primary: true,
                    },
                    {
                        type: 'button',
                        label: '移出列表',
                        actionId: 'skip-drop',
                        payload: String(item.billId),
                    },
                    { type: 'button', label: '返回问题账单', actionId: 'repair-cancel' },
                ],
            },
        ],
    };
}

export function buildHeader(status: ConsumerStatus): HeaderCard[] {
    const run = status.lastRun;
    return [
        {
            id: 'eb-sync',
            title: 'ezBookkeeping 同步',
            icon: 'wallet',
            value: run ? `已同步 ${run.pushed}` : '未同步',
            caption: status.pending > 0 ? `待重试 ${status.pending} 笔` : '点击立即同步',
            tone: status.pending > 0 ? 'WARNING' : 'DEFAULT',
            actionId: 'sync-now',
        },
    ];
}
