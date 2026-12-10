/**
 * `bills.v1` 数据集契约。
 *
 * provider（自动记账）发布，consumer（ezBookkeeping）消费，两侧共用这份类型。
 * 字段只增不减：新增字段时消费方必须容忍未知字段，破坏性变更必须升 `schema`。
 */

/** 数据集 key 与版本，manifest 与本文件必须一致 */
export const BILLS_KEY = 'bills';
export const BILLS_SCHEMA = 1;

/** 宿主记录 id 的前缀：`aa-{billId}`，同一账单更新时 id 不变 */
export const RECORD_ID_PREFIX = 'aa-';

export function recordIdOf(billId: number): string {
    return `${RECORD_ID_PREFIX}${billId}`;
}

/** 反解记录 id；不是本约定产生的 id 返回 null */
export function parseRecordId(recordId: string): number | null {
    if (!recordId.startsWith(RECORD_ID_PREFIX)) return null;
    const value = Number(recordId.substring(RECORD_ID_PREFIX.length));
    return Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * 一条已规范化的账单（数据集记录的 `data`）。
 *
 * `revision` 由 provider 按规范化内容计算，同一账单内容变化时 revision 变化。
 */
export interface BillDataV1 {
    source: 'autoaccounting';
    billId: number;
    /** 自动记账原始类型，如 `Expend` / `Income` / `Transfer` */
    type: string;
    money: number;
    fee: number;
    /** 账单时间（毫秒） */
    time: number;
    currency: string;
    shopName: string;
    shopItem: string;
    cateName: string;
    accountNameFrom: string;
    accountNameTo: string;
    bookName: string;
    app: string;
    channel: string;
    tags: string;
    remark: string;
    /** 自动记账的账单状态，已筛选时固定为 `Edited` */
    state: string;
    revision: string;
}

/**
 * 自动记账 `/bill/range` 返回的原始账单。
 *
 * 只声明用到的字段；服务端字段很多，多出来的直接忽略。
 */
export interface RawBill {
    id?: number;
    type?: string;
    money?: number;
    fee?: number;
    time?: number;
    currency?: string;
    shopName?: string;
    shopItem?: string;
    cateName?: string;
    accountNameFrom?: string;
    accountNameTo?: string;
    bookName?: string;
    app?: string;
    channel?: string;
    tags?: string;
    remark?: string;
    state?: string;
    groupId?: number;
}
