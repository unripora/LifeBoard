/**
 * 账户批量同步：优先用自动记账的账户镜像（`accounts.v1`）补齐，
 * 镜像不可用时回落到「扫描账单里出现过的账户名」。
 *
 * 全是本地数据集查询 + 目标端账户接口；不新增 provider 数据集、不触发重新授权。
 */

import type { EbClient } from './eb-api.js';
import { collectAccountNames, readAccountMirror } from './eb-dataset.js';
import { describe, saveState, type SyncState } from './eb-state.js';
import { accountCategoryOfKind } from './account-category.js';
import type { AccountKind } from '../shared-src/accounts/contract.js';

export interface AccountSyncResult {
    /** 本次新建的账户名 */
    created: string[];
    /** 目标端已有、直接复用的账户数 */
    existed: number;
    /** 目标端已存在同名账户、被合并的数量 */
    merged: number;
    failed: Array<{ name: string; reason: string }>;
    scanned: number;
    truncated: boolean;
    /** 账户镜像提供的账户数 */
    mirrored: number;
    /** 账户镜像是否可用（已授权且 provider 已发布） */
    mirrorAvailable: boolean;
}

/** 一个待补齐的账户：镜像给出的类型/币种优先，缺失时按名称推断 */
interface AccountPlan {
    name: string;
    kind?: AccountKind;
    currency?: string;
}

function compareName(a: AccountPlan, b: AccountPlan): number {
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

/**
 * 合并两份来源：先放镜像里的全部账户，再补上只在账单里出现过的名字。
 *
 * 镜像不可用（未授权 / 旧版 provider 没发布 / 还没跑过发布）时只用账单里的名字，
 * 结果里的 `mirrorAvailable=false` 让界面提示可以开启完整账户清单。
 */
function planAccounts(): {
    plans: AccountPlan[];
    scanned: number;
    truncated: boolean;
    mirrorAvailable: boolean;
    mirrored: number;
} {
    const mirror = readAccountMirror();
    const bills = collectAccountNames();
    if (!mirror) {
        return {
            plans: bills.names.map((name) => ({ name })),
            scanned: bills.scanned,
            truncated: bills.truncated,
            mirrorAvailable: false,
            mirrored: 0,
        };
    }
    const plans = new Map<string, AccountPlan>();
    for (const account of mirror.accounts) {
        plans.set(account.name, {
            name: account.name,
            kind: account.kind,
            currency: account.currency,
        });
    }
    for (const name of bills.names) {
        if (!plans.has(name)) plans.set(name, { name });
    }
    return {
        plans: [...plans.values()].sort(compareName),
        scanned: bills.scanned,
        truncated: bills.truncated,
        mirrorAvailable: true,
        mirrored: mirror.accounts.length,
    };
}

export async function syncAccounts(
    client: EbClient,
    state: SyncState,
): Promise<AccountSyncResult> {
    const plan = planAccounts();
    const accounts = await client.accounts();

    const byName = new Map<string, string>();
    let duplicateRows = 0;
    for (const account of accounts) {
        if (byName.has(account.name)) {
            duplicateRows++;
            continue;
        }
        byName.set(account.name, account.id);
    }

    const created: string[] = [];
    const failed: Array<{ name: string; reason: string }> = [];
    let existed = 0;
    for (const item of plan.plans) {
        if (byName.has(item.name)) {
            existed++;
            continue;
        }
        try {
            const id = await client.createAccount(item.name, {
                category: accountCategoryOfKind(item.name, item.kind),
                currency: item.currency,
            });
            byName.set(item.name, id);
            created.push(item.name);
        } catch (error) {
            failed.push({ name: item.name, reason: describe(error) });
        }
    }

    state.accountNames = Object.fromEntries(byName);
    state.scannedAt = Date.now();
    saveState(state);

    return {
        created,
        existed,
        merged: duplicateRows,
        failed,
        scanned: plan.scanned,
        truncated: plan.truncated,
        mirrored: plan.mirrored,
        mirrorAvailable: plan.mirrorAvailable,
    };
}
