/**
 * ezBookkeeping 同步（consumer）——读取自动记账发布的数据集并推送到自建 ezBookkeeping。
 *
 * ## 配置放在哪
 *
 * 地址/Token/默认账户与分类都进 `ctx.credentials`（Token 加密）。
 * 「登录」就是配置向导，流程在 `eb-login.ts`；本文件只做采集、健康检查与动作分发。
 *
 * ## 与 provider 的边界
 *
 * 不认识自动记账的接口、不读它的数据库；只按 `bills.v1` 契约消费。
 */

/// <reference path="../types/index.d.ts" />

import type {
    ActionResult,
    AuthState,
    FetchResult,
    HeaderCard,
    PluginHealth,
    TaskStepRequest,
    TaskStepResult,
    UiNode,
    WebPageOptions,
    WebPageResult,
} from '../types/plugin-contract.js';
import { EbAuthError, createClient } from './eb-api.js';
import { handleAction } from './eb-actions.js';
import { SLOT_LOGIN, credential, isConfigured, messageOf, readConfig, readDefaults } from './eb-config.js';
import { tryRelogin } from './eb-login.js';
import {
    DatasetMissingError,
    DatasetNotGrantedError,
    loadState,
    logLine,
    runSync,
    runSyncTaskStep,
} from './eb-sync.js';
import type { SyncOutcome } from './eb-sync.js';
import { buildHeader, buildRoot } from './ui.js';
import type { ConsumerStatus } from './ui.js';

export { login, logout } from './eb-login.js';

/** 把同步结果翻译成一句人话，供 toast / 指标之外的展示使用 */
function describeOutcome(outcome: SyncOutcome): string {
    if (outcome.dryRun) {
        return `将推送 ${outcome.pushed} 条，跳过 ${outcome.skipped}，变更 ${outcome.changed}`;
    }
    const parts = [`推送 ${outcome.pushed} 条`];
    if (outcome.skipped > 0) parts.push(`跳过 ${outcome.skipped}`);
    if (outcome.changed > 0) parts.push(`变更 ${outcome.changed}`);
    if (outcome.failed > 0) parts.push(`失败 ${outcome.failed}`);
    return parts.join('，');
}

function statusWith(toast?: string): ConsumerStatus {
    const state = loadState();
    const cfg = readConfig();
    const accountNames = state.accountNames ?? {};
    return {
        configured: isConfigured(),
        baseUrl: cfg.baseUrl,
        lastRun: state.lastRun.at > 0 ? state.lastRun : null,
        pending: state.pending.length,
        skipped: state.skipped.length,
        changed: Object.keys(state.changed ?? {}).length,
        consumedSeq: state.consumedSeq,
        datasetSeq: state.datasetSeq,
        unresolved: state.unresolved,
        accountSync: state.scannedAt
            ? { scannedAt: state.scannedAt, accounts: Object.keys(accountNames).length }
            : null,
        logs: state.logs.slice(0, 8),
        toast,
    };
}

/** 先按当前配置同步；鉴权失败且可自动续登时重试一次 */
async function runWithRelogin(dryRun: boolean): Promise<SyncOutcome> {
    try {
        return await runSync(readConfig(), readDefaults(), dryRun);
    } catch (error) {
        if (!(error instanceof EbAuthError)) throw error;
        if (!(await tryRelogin())) throw error;
        return await runSync(readConfig(), readDefaults(), dryRun);
    }
}

export async function authState(): Promise<AuthState> {
    if (!isConfigured()) return { state: 'loggedOut' };
    return { state: 'loggedIn', accountName: credential(SLOT_LOGIN) || readConfig().baseUrl };
}

// ---------------------------------------------------------------------------
// 采集与健康
// ---------------------------------------------------------------------------

export async function fetch(_date: string): Promise<FetchResult> {
    if (!isConfigured()) {
        return {
            status: 'failure',
            message: '尚未配置 ezBookkeeping，请先点「登录」填写地址与账号密码',
        };
    }

    try {
        const outcome = await runWithRelogin(false);
        // 有失败就不能报「没有新数据」：那会让用户以为真的没有账单
        if (outcome.failed > 0) {
            return {
                status: 'failure',
                message: `${outcome.failed} 笔账单推送失败（账户/分类未匹配或目标端报错），详见详情页日志`,
            };
        }
        if (outcome.pushed === 0) return [];
        return [{ metricKey: 'EB_SYNCED', value: outcome.pushed }];
    } catch (error) {
        const message = messageOf(error);
        if (error instanceof DatasetMissingError) {
            // 确定没有数据：不是故障，别让宿主判成不健康
            return { status: 'empty', reason: message };
        }
        if (error instanceof DatasetNotGrantedError) {
            return { status: 'failure', message };
        }
        if (error instanceof EbAuthError) {
            return { status: 'authRequired', message };
        }
        if (ctx.http.lastError() === 'timeout') {
            return { status: 'temporary', message };
        }
        return { status: 'failure', message };
    }
}

export async function health(): Promise<PluginHealth> {
    if (!isConfigured()) {
        return { status: 'degraded', message: '尚未配置 ezBookkeeping 地址与登录信息' };
    }
    try {
        await createClient(readConfig()).version();
        return { status: 'healthy' };
    } catch (error) {
        return { status: 'degraded', message: messageOf(error) };
    }
}

// ---------------------------------------------------------------------------
// UI 与动作
// ---------------------------------------------------------------------------

export function detailUi(): UiNode {
    return buildRoot(statusWith(), loadState());
}

export function headerUi(): HeaderCard[] {
    return buildHeader(statusWith());
}

export async function webPage(_options: WebPageOptions): Promise<WebPageResult> {
    const baseUrl = readConfig().baseUrl;
    return { external: baseUrl || null };
}

/** 刷新整页（含「问题账单」页签） */
function refreshRoot(toast?: string): ActionResult {
    return { type: 'refreshUi', root: buildRoot(statusWith(toast), loadState()) };
}

/**
 * 宿主任务的一步（`ctx.task.run` → 宿主调 `taskStep`）。
 *
 * 每次只推进一批，批间由宿主释放插件线程；进度与取消由宿主负责。
 */
export async function taskStep(request: TaskStepRequest): Promise<TaskStepResult> {
    if (request.kind !== 'sync-bills') return { finished: true };
    if (!isConfigured()) {
        return { failed: true, message: '尚未配置 ezBookkeeping，请先点「登录」' };
    }
    try {
        const outcome = await runSyncTaskStep(
            readConfig(),
            readDefaults(),
            request.cursor,
            request.budgetMs,
        );
        return {
            cursor: String(outcome.cursor),
            done: outcome.done,
            message: outcome.message,
            finished: outcome.finished,
        };
    } catch (error) {
        return { failed: true, message: messageOf(error) };
    }
}

export async function onAction(actionId: string, value?: string): Promise<ActionResult> {
    const runAction = async (dryRun: boolean): Promise<ActionResult> => {
        if (!isConfigured()) {
            return { type: 'showMessage', text: '请先点「登录」配置地址与账号密码' };
        }
        try {
            const outcome = await runWithRelogin(dryRun);
            if (dryRun) {
                return refreshRoot(describeOutcome(outcome));
            }
            const parts = [describeOutcome(outcome)];
            if (outcome.pendingFull) {
                parts.push(`待修复已达 ${outcome.pending} 条，先处理后再同步`);
            } else if (outcome.remaining > 0) {
                parts.push(`剩余 ${outcome.remaining} 条，可再点「立即同步」继续`);
            } else {
                parts.push('已全部同步');
            }
            return refreshRoot(parts.join('；'));
        } catch (error) {
            const message = messageOf(error);
            const state = loadState();
            logLine(state, 'e', `同步失败：${message}`);
            return refreshRoot(message);
        }
    };

    const handled = await handleAction(actionId, value, {
        readConfig,
        readDefaults,
        configured: isConfigured(),
        refresh: refreshRoot,
        describe: messageOf,
        runSync: runAction,
    });
    return handled ?? { type: 'noop' };
}
