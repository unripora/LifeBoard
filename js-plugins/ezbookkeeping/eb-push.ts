/**
 * 账单 → ezBookkeeping 交易：账户/分类解析、交易参数组装、新增与修改。
 *
 * 自动同步与手动修复共用这里的映射，避免两条路径出现不一致的错账。
 */

import type { BillDataV1 } from '../shared-src/bills/contract.js';
import {
    buildComment,
    destinationAccountName,
    mapBillType,
    sourceAccountName,
    splitCategory,
    toCents,
    toSeconds,
    utcOffsetOf,
} from '../shared-src/bills/mapping.js';
import type {
    EbAccount,
    EbCategory,
    EbCategoryType,
    EbClient,
    EbTransactionBody,
    EbTransactionModifyBody,
} from './eb-api.js';
import { describe, type SyncState } from './eb-state.js';

export interface Defaults {
    account: string;
    expenseCategory: string;
    incomeCategory: string;
}

export interface PushOverride {
    sourceAccountId?: string;
    destinationAccountId?: string;
    categoryId?: string;
}

export interface PushContext {
    client: EbClient;
    defaults: Defaults;
    accounts: AccountIndex;
    categories: CategoryIndex;
    usedSeconds: Set<number>;
    dryRun: boolean;
    state: SyncState;
}

export interface PushResult {
    ok: boolean;
    skipped?: boolean;
    transactionId?: string;
    timeSec?: number;
    reason?: string;
}

/** 组装后的交易参数；新增与修改共用同一套映射。 */
export interface PreparedTransaction {
    ok: boolean;
    skipped?: boolean;
    body?: EbTransactionBody;
    timeSec?: number;
    reason?: string;
}

class CategoryIndex {
    private readonly tops: EbCategory[];
    private readonly byName: Map<string, EbCategory> = new Map();

    constructor(
        private readonly client: EbClient,
        categories: EbCategory[],
    ) {
        this.tops = categories;
        for (const node of categories) {
            this.byName.set(this.key(node.type as EbCategoryType, node.name), node);
        }
    }

    private key(type: EbCategoryType, name: string): string {
        return `${type}:${name}`;
    }

    find(type: EbCategoryType, name: string): EbCategory | null {
        const target = (name ?? '').trim();
        if (!target) return null;
        const top = this.byName.get(this.key(type, target));
        if (top) return top;
        for (const node of this.byName.values()) {
            if (node.type !== type) continue;
            const child = node.children.find((item) => item.name === target);
            if (child) return child;
        }
        return null;
    }

    firstOf(type: EbCategoryType): EbCategory | null {
        return this.tops.find((node) => node.type === type) ?? null;
    }

    /**
     * 解析分类名（`父-子`）。
     *
     * ezBookkeeping 的交易**只能挂二级分类**，不能直接用一级分类。
     * 所以这里始终返回子分类：没写子类时用「其他」，缺失时自动创建。
     */
    async resolve(
        type: EbCategoryType,
        cateName: string,
        fallbackName: string,
        dryRun = false,
    ): Promise<string> {
        const parts = splitCategory(cateName);
        const wanted = parts.parent === '其他' || parts.parent === '其它' ? '' : parts.parent;

        if (!wanted) return this.fallback(type, fallbackName, dryRun);

        let parent = this.byName.get(this.key(type, wanted)) ?? null;
        if (!parent) {
            // 预览不能真的建分类：给一个占位 id，让流程继续往下走
            if (dryRun) return 'dry-run-category';
            try {
                const id = await this.client.createCategory(type, wanted, '');
                parent = { id, name: wanted, type, children: [] };
                this.byName.set(this.key(type, wanted), parent);
            } catch (error) {
                // 创建失败不阻断：回落到默认分类并让调用方记录告警
                throw new Error(`创建分类「${wanted}」失败：${describe(error)}`);
            }
        }

        return this.ensureChild(type, parent, parts.child, dryRun);
    }

    /** 保证返回一个可用的二级分类；没有子类名时用「其他」 */
    private async ensureChild(
        type: EbCategoryType,
        parent: EbCategory,
        childName: string,
        dryRun: boolean,
    ): Promise<string> {
        const wanted = (childName ?? '').trim() || '其他';
        const child = parent.children.find((item) => item.name === wanted);
        if (child) return child.id;
        if (dryRun) return 'dry-run-category';

        try {
            const id = await this.client.createCategory(type, wanted, parent.id);
            parent.children.push({ id, name: wanted, type, children: [] });
            return id;
        } catch (error) {
            throw new Error(`创建分类「${parent.name}-${wanted}」失败：${describe(error)}`);
        }
    }

    /** 默认分类：按名字找，找不到用该类型第一个；同样必须落到二级分类 */
    async fallback(type: EbCategoryType, fallbackName: string, dryRun: boolean): Promise<string> {
        const named = fallbackName ? this.find(type, fallbackName) : null;
        let node = named ?? this.firstOf(type);
        if (!node) {
            // 连一级分类都没有（常见于「转账」）：预览给占位，实际同步时补一个
            if (dryRun) return 'dry-run-category';
            const topName = type === 3 ? '转账' : '其他';
            const id = await this.client.createCategory(type, topName, '');
            node = { id, name: topName, type, children: [] };
            this.tops.push(node);
            this.byName.set(this.key(type, topName), node);
        }
        // 命中的本身就是子分类，可以直接用
        if (!this.tops.some((top) => top.id === node!.id)) return node.id;
        return this.ensureChild(type, node, '其他', dryRun);
    }
}

/**
 * 账户索引：自动记账的账户名就是用户自己命名的资产账户，
 * 目标端没有同名账户时**自动新建**，而不是把账单挂进待重试。
 *
 * 账单没有账户名且没配默认账户时，落到「现金」账户。
 */
class AccountIndex {
    private index = new Map<string, string>();

    constructor(accounts: EbAccount[]) {
        for (const item of accounts) {
            if (!this.index.has(item.name)) this.index.set(item.name, item.id);
        }
    }

    async resolve(
        client: EbClient,
        name: string,
        fallbackName: string,
        dryRun: boolean,
    ): Promise<string> {
        const target = (name ?? '').trim();
        const fallback = (fallbackName ?? '').trim();

        // 优先按账单里的账户名；没有名字时才用默认账户；两者都没有就落到「现金」
        const wanted = target || fallback || '现金';

        const existed = this.index.get(wanted);
        if (existed) return existed;
        if (dryRun) return 'dry-run-account';

        const id = await client.createAccount(wanted);
        this.index.set(wanted, id);
        return id;
    }
}

/** 同秒冲突：+1 秒避让，最多 60 秒 */
function avoidSecond(base: number, used: Set<number>): number | null {
    let value = base;
    while (used.has(value)) {
        value++;
        if (value - base > 60) return null;
    }
    return value;
}

/**
 * 只组装交易参数，不发请求。
 *
 * 新增（`pushBill`）与修改（`modifyBill`）共用：两边若各写一份映射，
 * 迟早出现「自动同步用 A 规则、手动修复用 B 规则」的错账。
 */
export async function buildTransaction(
    bill: BillDataV1,
    push: PushContext,
    override: PushOverride = {},
    /**
     * 是否做同秒避让。
     *
     * 新增必须避让；修改已存在交易时必须为 `false`——它自己的时间就在
     * `usedSeconds` 里，避让会把时间每改一次往后推 1 秒。
     */
    avoidConflicts = true,
): Promise<PreparedTransaction> {
    const mapping = mapBillType(bill.type);

    const accountName = sourceAccountName(bill);
    let sourceId: string;
    if (override.sourceAccountId) {
        sourceId = override.sourceAccountId;
    } else {
        try {
            sourceId = await push.accounts.resolve(
                push.client,
                accountName,
                push.defaults.account,
                push.dryRun,
            );
        } catch (error) {
            return { ok: false, reason: `账户处理失败：${describe(error)}` };
        }
    }

    let destinationId: string | undefined;
    if (mapping.txType === 4) {
        if (override.destinationAccountId) {
            destinationId = override.destinationAccountId;
        } else {
            const destName = destinationAccountName(bill);
            try {
                destinationId = await push.accounts.resolve(
                    push.client,
                    destName,
                    push.defaults.account,
                    push.dryRun,
                );
            } catch (error) {
                return { ok: false, reason: `转入账户处理失败：${describe(error)}` };
            }
        }
        // 自动记账里偶尔会把同一账户记成转账（转出=转入）：服务端拒绝，直接跳过
        if (destinationId === sourceId) {
            return { ok: true, skipped: true, reason: '转出与转入账户相同，已跳过' };
        }
    }

    let categoryId: string | undefined;
    if (override.categoryId) {
        categoryId = override.categoryId;
    } else {
        try {
            // 转账也必须挂「转账」类型的二级分类，否则服务端报 category not found
            if (mapping.txType === 4) {
                categoryId = await push.categories.resolve(3, bill.cateName, '', push.dryRun);
            } else {
                const fallback =
                    mapping.categoryType === 1
                        ? push.defaults.incomeCategory
                        : push.defaults.expenseCategory;
                categoryId = await push.categories.resolve(
                    mapping.categoryType,
                    bill.cateName,
                    fallback,
                    push.dryRun,
                );
            }
        } catch (error) {
            return { ok: false, reason: describe(error) };
        }
    }

    const cents = toCents(bill.money);
    if (cents <= 0) return { ok: false, reason: '金额为 0' };

    const baseTime = toSeconds(bill.time);
    const timeSec = avoidConflicts ? avoidSecond(baseTime, push.usedSeconds) : baseTime;
    if (timeSec === null) return { ok: false, reason: '同一秒的交易过多（顺延 60 秒仍冲突）' };

    const body: EbTransactionBody = {
        type: mapping.txType,
        categoryId,
        time: timeSec,
        utcOffset: utcOffsetOf(ctx.credentials.get('ebTimezone') || 'Asia/Shanghai'),
        sourceAccountId: sourceId,
        sourceAmount: cents,
        comment: buildComment(bill),
    };
    if (mapping.txType === 4) {
        body.destinationAccountId = destinationId;
        body.destinationAmount = cents;
    }

    if (push.dryRun) {
        push.usedSeconds.add(timeSec);
    }
    return { ok: true, body, timeSec };
}

/** 推送单条账单；`override` 来自手动修复编辑器 */
export async function pushBill(
    bill: BillDataV1,
    push: PushContext,
    override: PushOverride = {},
): Promise<PushResult> {
    const prepared = await buildTransaction(bill, push, override);
    if (!prepared.ok || prepared.skipped) {
        return {
            ok: prepared.ok,
            skipped: prepared.skipped,
            reason: prepared.reason,
        };
    }
    const timeSec = prepared.timeSec ?? toSeconds(bill.time);
    if (push.dryRun) {
        return { ok: true, timeSec, transactionId: 'dry-run' };
    }
    try {
        const transactionId = await push.client.addTransaction(prepared.body!);
        push.usedSeconds.add(timeSec);
        return { ok: true, transactionId, timeSec };
    } catch (error) {
        return { ok: false, reason: describe(error) };
    }
}

/** 修改已存在交易（上游 revision 变化后重推）。 */
export async function modifyBill(
    bill: BillDataV1,
    push: PushContext,
    transactionId: string,
    override: PushOverride = {},
): Promise<PushResult> {
    if (!transactionId) {
        return { ok: false, reason: '缺少目标端交易 id，请先执行一次核对' };
    }
    const prepared = await buildTransaction(bill, push, override, false);
    if (!prepared.ok || prepared.skipped) {
        return {
            ok: prepared.ok,
            skipped: prepared.skipped,
            reason: prepared.reason,
        };
    }
    const body: EbTransactionModifyBody = { ...prepared.body!, id: transactionId };
    try {
        await push.client.modifyTransaction(body);
        return { ok: true, transactionId, timeSec: prepared.timeSec };
    } catch (error) {
        return { ok: false, reason: describe(error) };
    }
}

/** 组装一次同步/修复要用的推送上下文 */
export async function buildPushContext(
    client: EbClient,
    defaults: Defaults,
    state: SyncState,
    dryRun: boolean,
): Promise<PushContext> {
    const accounts = await client.accounts();
    const categories = await client.categories();
    const used = new Set<number>(Object.values(state.bills).map((item) => item.timeSec));
    for (const item of state.pending) used.add(toSeconds(item.bill.time));
    return {
        client,
        defaults,
        accounts: new AccountIndex(accounts),
        categories: new CategoryIndex(client, categories),
        usedSeconds: used,
        dryRun,
        state,
    };
}
