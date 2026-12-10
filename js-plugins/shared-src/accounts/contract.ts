/**
 * `accounts.v1` 数据集契约：自动记账的账户清单镜像。
 *
 * provider（自动记账数据源）从 `/assets/list` 读取后**整表替换**发布，
 * consumer（ezBookkeeping）全量读取，用来补齐账单里没出现过的账户。
 * 字段只增不减；破坏性变更必须升 `schema`。
 */

/** 数据集 key 与版本，manifest 与本文件必须一致 */
export const ACCOUNTS_KEY = 'accounts';
export const ACCOUNTS_SCHEMA = 1;

/** 宿主记录 id 前缀：`aa-asset-{assetId}`，同一账户更新时 id 不变 */
export const ACCOUNT_RECORD_PREFIX = 'aa-asset-';

/** 账户性质：决定消费端建账户时的类型，不参与去重 */
export type AccountKind = 'asset' | 'credit' | 'receivable' | 'payable';

export interface AccountDataV1 {
    source: 'autoaccounting';
    /** 自动记账资产 id；稳定，可用于去重 */
    assetId: number;
    name: string;
    kind: AccountKind;
    /** 原始 `AssetsType`：NORMAL / CREDIT / BORROWER / CREDITOR */
    type: string;
    /** ISO 4217 币种代码 */
    currency: string;
}

/** 自动记账 `/assets/list` 返回的原始资产；只声明用到的字段 */
export interface RawAsset {
    id?: number;
    name?: string;
    type?: string;
    currency?: string;
}

const KIND_BY_TYPE: Record<string, AccountKind> = {
    NORMAL: 'asset',
    CREDIT: 'credit',
    BORROWER: 'receivable',
    CREDITOR: 'payable',
};

export function accountRecordId(assetId: number): string {
    return `${ACCOUNT_RECORD_PREFIX}${assetId}`;
}

/** 原始资产 → 数据集记录；缺 id/name 的脏数据返回 null，不发布 */
export function normalizeAccount(raw: RawAsset): AccountDataV1 | null {
    const assetId = Number(raw.id ?? 0);
    const name = (raw.name ?? '').trim();
    if (!Number.isFinite(assetId) || assetId <= 0 || !name) return null;
    const type = (raw.type ?? '').trim().toUpperCase() || 'NORMAL';
    const code = (raw.currency ?? '').trim().toUpperCase();
    return {
        source: 'autoaccounting',
        assetId,
        name,
        kind: KIND_BY_TYPE[type] ?? 'asset',
        type,
        currency: /^[A-Z]{3}$/.test(code) ? code : 'CNY',
    };
}
