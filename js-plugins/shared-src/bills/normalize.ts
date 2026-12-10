/**
 * provider 侧的纯函数：解析币种、过滤、规范化、计算 revision、截断。
 *
 * 全部无副作用，便于单测；网络与落盘留在 `main.ts`。
 */

import type { BillDataV1, RawBill } from './contract.js';

/** 注入式 sha256（宿主提供），入参是字节数组，返回十六进制小写字符串 */
export type Sha256Hex = (bytes: number[]) => string;

/** 规范化内容参与 revision 的顺序固定，避免键序差异造成假「变更」 */
const REVISION_FIELDS = [
    'billId',
    'type',
    'money',
    'fee',
    'time',
    'currency',
    'shopName',
    'shopItem',
    'cateName',
    'accountNameFrom',
    'accountNameTo',
    'bookName',
    'app',
    'channel',
    'tags',
    'remark',
    'state',
] as const;

/**
 * 解析币种代码。
 *
 * 新版本字段是 JSON（`{"code":"CNY",...}`），4 月版是纯代码字符串；
 * 解析不出时返回空串（调用方按「非 CNY」过滤掉）。
 */
export function currencyCode(raw: string | undefined): string {
    const text = (raw ?? '').trim();
    if (!text) return '';
    if (!text.startsWith('{')) return text.toUpperCase();
    try {
        const value = JSON.parse(text) as { code?: unknown };
        return typeof value.code === 'string' ? value.code.trim().toUpperCase() : '';
    } catch {
        return '';
    }
}

/** 金额保留两位小数，避免浮点噪声进入 revision */
export function roundMoney(value: number): number {
    return Math.round(value * 100) / 100;
}

/**
 * 是否该进入数据集。
 *
 * 口径：已整理（`Edited` 或 `Synced`）、父账单（`groupId === -1`）、人民币、金额 > 0。
 * 只有 `Wait2Edit` 表示还没整理完，带有脏分类/账户，排除。
 * `groupId` 缺失时按父账单处理——4 月版与新版默认都是 -1。
 */
export function shouldInclude(raw: RawBill): boolean {
    const state = (raw.state ?? '').trim();
    if (state !== 'Edited' && state !== 'Synced') return false;
    if (typeof raw.groupId === 'number' && raw.groupId !== -1) return false;
    if (currencyCode(raw.currency) !== 'CNY') return false;
    return typeof raw.money === 'number' && raw.money > 0;
}

/** 是否落在回溯窗口内；`windowDays <= 0` 表示不限 */
export function inWindow(timeMs: number, nowMs: number, windowDays: number): boolean {
    if (windowDays <= 0) return true;
    return timeMs >= nowMs - windowDays * 86_400_000;
}

/**
 * 原始账单 → 规范化数据。
 *
 * 缺 `id` / `time` 的脏数据返回 null，由调用方计数跳过。
 */
export function normalize(raw: RawBill): BillDataV1 | null {
    if (typeof raw.id !== 'number' || raw.id <= 0) return null;
    if (typeof raw.time !== 'number' || raw.time <= 0) return null;

    return {
        source: 'autoaccounting',
        billId: raw.id,
        type: (raw.type ?? '').trim(),
        money: roundMoney(raw.money ?? 0),
        fee: roundMoney(raw.fee ?? 0),
        time: raw.time,
        currency: 'CNY',
        shopName: (raw.shopName ?? '').trim(),
        shopItem: (raw.shopItem ?? '').trim(),
        cateName: (raw.cateName ?? '').trim(),
        accountNameFrom: (raw.accountNameFrom ?? '').trim(),
        accountNameTo: (raw.accountNameTo ?? '').trim(),
        bookName: (raw.bookName ?? '').trim(),
        app: (raw.app ?? '').trim(),
        channel: (raw.channel ?? '').trim(),
        tags: (raw.tags ?? '').trim(),
        remark: (raw.remark ?? '').trim(),
        state: 'Edited',
        revision: '',
    };
}

/** 计算 revision：字段顺序固定 + 紧凑 JSON，取 sha256 前 16 位 */
export function computeRevision(data: BillDataV1, sha256: Sha256Hex): string {
    const canonical: Record<string, unknown> = {};
    for (const field of REVISION_FIELDS) {
        canonical[field] = data[field];
    }
    const bytes = textToUtf8(JSON.stringify(canonical));
    return sha256(bytes).substring(0, 16);
}

/** revision 回填；返回新对象，不改入参 */
export function withRevision(data: BillDataV1, sha256: Sha256Hex): BillDataV1 {
    return { ...data, revision: computeRevision(data, sha256) };
}

/** 按 time 升序、id 升序排序（与设计口径一致） */
export function sortBills(bills: BillDataV1[]): BillDataV1[] {
    return [...bills].sort((a, b) => (a.time === b.time ? a.billId - b.billId : a.time - b.time));
}

/**
 * 只保留最新 `max` 条。
 *
 * 超限时丢弃**最旧**的记录，保证 consumer 首次读取不会立刻遇到 `hasGap`。
 * 返回仍按时间升序，方便按批发布。
 */
export function keepLatest(bills: BillDataV1[], max: number): BillDataV1[] {
    if (max <= 0 || bills.length <= max) return sortBills(bills);
    return sortBills(bills).slice(bills.length - max);
}

/** QuickJS 没有 TextEncoder：这里按 UTF-8 手工编码（与 ctx.codec.utf8Encode 等价） */
export function textToUtf8(text: string): number[] {
    const out: number[] = [];
    for (let i = 0; i < text.length; i++) {
        let code = text.charCodeAt(i);
        if (code < 0x80) {
            out.push(code);
        } else if (code < 0x800) {
            out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
        } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
            const next = text.charCodeAt(i + 1);
            if (next >= 0xdc00 && next <= 0xdfff) {
                code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
                i++;
                out.push(
                    0xf0 | (code >> 18),
                    0x80 | ((code >> 12) & 0x3f),
                    0x80 | ((code >> 6) & 0x3f),
                    0x80 | (code & 0x3f),
                );
                continue;
            }
            out.push(0xef, 0xbf, 0xbd);
        } else if (code >= 0xdc00 && code <= 0xdfff) {
            out.push(0xef, 0xbf, 0xbd);
        } else {
            out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
        }
    }
    return out;
}
