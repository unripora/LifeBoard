/**
 * 读取自动记账发布的数据集：分页、全量扫描、按 billId 找最新 revision。
 *
 * 全部是本地查询（`ctx.dataset.query`），不发网络请求；错误统一翻译成可展示文案。
 */

import type { BillDataV1 } from '../shared-src/bills/contract.js';
import { RECORD_ID_PREFIX } from '../shared-src/bills/contract.js';
import type { AccountDataV1 } from '../shared-src/accounts/contract.js';
import { ACCOUNTS_KEY, ACCOUNTS_SCHEMA } from '../shared-src/accounts/contract.js';
import { destinationAccountName, sourceAccountName } from '../shared-src/bills/mapping.js';
import { describe } from './eb-state.js';

/** provider 的 id 与数据集契约，必须与 manifest 一致 */
export const PROVIDER_ID = 'com.lifeboard.plugin.autoaccounting';
export const DATASET_KEY = 'bills';
export const DATASET_SCHEMA = 1;

/** 单页读取条数 */
const QUERY_LIMIT = 200;
/** 与 provider 的 maxRecords（2 万条）对齐，覆盖完整数据集。 */
const SCAN_MAX_PAGES = 100;

/** 未授权读取数据集：文案要能指导用户去设置页授权 */
export class DatasetNotGrantedError extends Error {}
/** provider 还没发布过任何数据（手机端没装/没跑自动记账插件） */
export class DatasetMissingError extends Error {}

export interface DatasetRecord {
    seq: number;
    id: string;
    at: number;
    data: unknown;
}

export interface DatasetPage {
    records: DatasetRecord[];
    nextSeq: number;
    hasMore: boolean;
    hasGap: boolean;
    earliestSeq: number | null;
    lastSeq: number;
}

export function queryPage(afterSeq: number): DatasetPage {
    try {
        return ctx.dataset.query({
            provider: PROVIDER_ID,
            key: DATASET_KEY,
            schema: DATASET_SCHEMA,
            afterSeq,
            limit: QUERY_LIMIT,
        });
    } catch (error) {
        const message = describe(error);
        if (message.includes('DATASET_NOT_GRANTED')) {
            throw new DatasetNotGrantedError(
                '尚未授权读取自动记账数据：请到插件详情「设置 → 数据共享」授权后重试',
            );
        }
        if (message.includes('DATASET_NOT_FOUND')) {
            throw new DatasetMissingError(
                '未找到自动记账数据；自动记账数据源插件只在手机端发布数据集，请先在手机上安装并发布',
            );
        }
        throw new Error(`读取数据集失败：${message}`);
    }
}

function asBill(data: unknown): BillDataV1 | null {
    const bill = data as BillDataV1 | null;
    if (!bill || typeof bill.billId !== 'number') return null;
    return bill;
}

function billIdOfRecord(record: DatasetRecord): number | null {
    const bill = asBill(record.data);
    if (bill) return bill.billId;
    if (record.id.startsWith(RECORD_ID_PREFIX)) {
        const value = Number(record.id.substring(RECORD_ID_PREFIX.length));
        return Number.isFinite(value) && value > 0 ? value : null;
    }
    return null;
}

/** 全量扫描数据集（本地查询、不发网络），到上限即截断 */
function scanDataset(visit: (record: DatasetRecord) => void): {
    scanned: number;
    truncated: boolean;
} {
    let afterSeq = 0;
    let scanned = 0;
    let pages = 0;
    while (pages < SCAN_MAX_PAGES) {
        pages++;
        const page = queryPage(afterSeq);
        for (const record of page.records) {
            scanned++;
            visit(record);
        }
        if (!page.hasMore) return { scanned, truncated: false };
        afterSeq = Math.max(afterSeq, page.nextSeq);
    }
    return { scanned, truncated: true };
}

/** 收集指定 billId 的最新 revision（同一账单 upsert 后 seq 更高，后写覆盖） */
export function findLatestBills(ids: Set<number>): Map<number, BillDataV1> {
    const latest = new Map<number, BillDataV1>();
    if (ids.size === 0) return latest;
    scanDataset((record) => {
        const billId = billIdOfRecord(record);
        if (billId === null || !ids.has(billId)) return;
        const bill = asBill(record.data);
        if (bill) latest.set(billId, bill);
    });
    return latest;
}

export function findLatestBill(billId: number): BillDataV1 | null {
    return findLatestBills(new Set([billId])).get(billId) ?? null;
}

/** 账户镜像：provider 每次整表 replace，所以只能全量读、不能用游标增量 */
export interface AccountMirror {
    accounts: AccountDataV1[];
    truncated: boolean;
}

/**
 * 读取自动记账的账户清单（`accounts.v1`）。
 *
 * 未授权、provider 未发布、或旧版 provider 没有该数据集时返回 null，
 * 调用方据此回落到「从账单里出现的账户名推断」。
 */
export function readAccountMirror(): AccountMirror | null {
    const accounts: AccountDataV1[] = [];
    let afterSeq = 0;
    let pages = 0;
    while (pages < SCAN_MAX_PAGES) {
        pages++;
        let page: DatasetPage;
        try {
            page = ctx.dataset.query({
                provider: PROVIDER_ID,
                key: ACCOUNTS_KEY,
                schema: ACCOUNTS_SCHEMA,
                afterSeq,
                limit: QUERY_LIMIT,
            });
        } catch (error) {
            const message = describe(error);
            if (
                message.includes('DATASET_NOT_GRANTED') ||
                message.includes('DATASET_NOT_FOUND') ||
                message.includes('DATASET_NOT_DECLARED') ||
                message.includes('DATASET_SCHEMA_MISMATCH')
            ) {
                return null;
            }
            throw new Error(`读取账户清单失败：${message}`);
        }
        for (const record of page.records) {
            const account = record.data as AccountDataV1 | null;
            const name = (account?.name ?? '').trim();
            if (account && name) accounts.push({ ...account, name });
        }
        if (!page.hasMore) return { accounts, truncated: false };
        afterSeq = Math.max(afterSeq, page.nextSeq);
    }
    return { accounts, truncated: true };
}

/** 扫描数据集里出现过的全部账户名（含转出/转入） */
export function collectAccountNames(): {
    names: string[];
    scanned: number;
    truncated: boolean;
} {
    const names = new Set<string>();
    const result = scanDataset((record) => {
        const bill = asBill(record.data);
        if (!bill) return;
        const from = (sourceAccountName(bill) ?? '').trim();
        const to = (destinationAccountName(bill) ?? '').trim();
        if (from) names.add(from);
        if (to) names.add(to);
    });
    return { names: [...names].sort(), scanned: result.scanned, truncated: result.truncated };
}
