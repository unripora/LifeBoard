/**
 * provider 详情页：只展示**已落盘的状态**，不在这里发网络请求。
 *
 * 实时连通性走 `health()`（详情页打开时宿主会问），发布走「立即发布」。
 */

import type { UiNode } from '../types/plugin-contract.js';

export interface ProviderStatus {
    baseUrl: string;
    lastRun: {
        at: number;
        pulled: number;
        changed: number;
        published: number;
        lastSeq: number;
        message: string;
        accounts?: number;
        accountsMessage?: string;
    } | null;
    /** 数据集中当前实际保存的条数与游标；读不到时为 null */
    dataset: { recordCount: number; lastSeq: number } | null;
    /** 账户清单数据集（accounts.v1）的条数与游标；读不到时为 null */
    accountsDataset: { recordCount: number; lastSeq: number } | null;
    logs: Array<{ at: number; level: string; text: string }>;
    /** 本次动作的结果提示，仅当次渲染展示 */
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

export function buildDetail(status: ProviderStatus): UiNode {
    const run = status.lastRun;
    const children: UiNode[] = [];

    if (status.toast) {
        children.push({ type: 'text', body: status.toast, tone: 'warn', card: false });
    }

    children.push({
        type: 'statusCard',
        label: '数据共享',
        value: '账单流水 · bills.v1 / 账户清单 · accounts.v1',
        tone: 'ok',
        detail: '已整理（Edited / Synced）的人民币账单与账户清单会发布到数据集，由其他插件授权读取',
    });

    children.push({
        type: 'keyValue',
        entries: [
            { key: '自动记账地址', value: status.baseUrl },
            { key: '上次发布', value: run ? formatTime(run.at) : '尚未发布' },
            { key: '上次结果', value: run ? run.message : '—' },
            { key: '拉取 / 变更 / 写入', value: run ? `${run.pulled} / ${run.changed} / ${run.published}` : '—' },
            {
                key: '账单数据集',
                value: status.dataset
                    ? `${status.dataset.recordCount} 条 · 游标 ${status.dataset.lastSeq}`
                    : '暂无数据',
            },
            {
                key: '账户数据集',
                value: status.accountsDataset
                    ? `${status.accountsDataset.recordCount} 个`
                    : '暂无数据',
            },
        ],
    });

    if (run?.accountsMessage) {
        children.push({
            type: 'text',
            body: `账户清单发布失败：${run.accountsMessage}`,
            tone: 'warn',
            card: false,
        });
    }

    // 发布状态卡：详情页与主界面页签渲染同一棵子树，状态必须在这里给全，
    // 否则卡片加到页签后只能看到按钮
    const dataset = status.dataset
    const accountCount = run?.accounts
    children.push({
        type: 'column',
        card: true,
        title: '发布状态',
        widget: { id: 'aa-publish-status', title: '发布状态', size: 'large' },
        children: [
            {
                type: 'keyValue',
                entries: [
                    { key: '自动记账地址', value: status.baseUrl },
                    { key: '上次发布', value: run ? formatTime(run.at) : '尚未发布' },
                    { key: '上次结果', value: run ? run.message : '—' },
                    {
                        key: '拉取 / 变更 / 写入',
                        value: run ? `${run.pulled} / ${run.changed} / ${run.published}` : '—',
                    },
                    {
                        key: '账单数据集',
                        value: dataset ? `${dataset.recordCount} 条 · 游标 ${dataset.lastSeq}` : '暂无数据',
                    },
                    {
                        key: '账户数据集',
                        value: status.accountsDataset ? `${status.accountsDataset.recordCount} 个` : '暂无数据',
                    },
                    {
                        key: '账户清单',
                        value:
                            accountCount === undefined
                                ? '—'
                                : accountCount > 0
                                  ? `已发布 ${accountCount} 个`
                                  : '没有可发布的账户',
                    },
                ],
            },
            {
                type: 'row',
                children: [
                    { type: 'button', label: '立即发布', actionId: 'publish-now', primary: true },
                    { type: 'button', label: '预览', actionId: 'dry-run' },
                ],
            },
        ],
    });

    children.push({
        type: 'row',
        children: [{ type: 'button', label: '重建索引', actionId: 'reset-index' }],
    });

    children.push({
        type: 'text',
        body: '本插件必须与自动记账安装在同一台手机上；桌面端只能查看，无法读取手机上的自动记账数据。',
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
