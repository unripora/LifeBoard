/**
 * consumer 侧的纯函数：自动记账账单 → ezBookkeeping 交易参数。
 *
 * 只做「值到值」的转换，不读配置、不发请求；账户/分类 id 的解析留在 `eb-sync.ts`。
 */

import type { BillDataV1 } from './contract.js';

/** ezBookkeeping 交易类型：2 收入 / 3 支出 / 4 转账 */
export type EbTransactionType = 2 | 3 | 4;

/** ezBookkeeping 分类类型：1 收入 / 2 支出 / 3 转账 */
export type EbCategoryType = 1 | 2 | 3;

export interface TypeMapping {
    txType: EbTransactionType;
    categoryType: EbCategoryType;
    /** 备注前缀，基础类型为空串 */
    marker: string;
}

const TYPE_MAP: Record<string, TypeMapping> = {
    Expend: { txType: 3, categoryType: 2, marker: '' },
    ExpendReimbursement: { txType: 3, categoryType: 2, marker: '[报销]' },
    ExpendLending: { txType: 3, categoryType: 2, marker: '[借出]' },
    ExpendRepayment: { txType: 3, categoryType: 2, marker: '[还款]' },
    Income: { txType: 2, categoryType: 1, marker: '' },
    IncomeReimbursement: { txType: 2, categoryType: 1, marker: '[报销]' },
    IncomeLending: { txType: 2, categoryType: 1, marker: '[借入]' },
    IncomeRepayment: { txType: 2, categoryType: 1, marker: '[还款]' },
    IncomeRefund: { txType: 2, categoryType: 1, marker: '[退款]' },
    Transfer: { txType: 4, categoryType: 3, marker: '[转账]' },
};

/**
 * 未知类型按支出处理并加标记：宁可让用户看到一笔带标记的支出，
 * 也不要因为类型新增而整批中断。
 */
export function mapBillType(raw: string): TypeMapping {
    return TYPE_MAP[(raw ?? '').trim()] ?? { txType: 3, categoryType: 2, marker: '[未知类型]' };
}

/** 付款/转出账户名；收入没有 from 时用 to 兜底 */
export function sourceAccountName(data: BillDataV1): string {
    const mapping = mapBillType(data.type);
    if (mapping.txType === 2) return data.accountNameTo || data.accountNameFrom;
    return data.accountNameFrom || data.accountNameTo;
}

/** 收款/转入账户名；非转账时为空 */
export function destinationAccountName(data: BillDataV1): string {
    if (mapBillType(data.type).txType !== 4) return '';
    return data.accountNameTo || data.accountNameFrom;
}

/** 分类名拆成「父-子」；没有分隔符时只有父级 */
export function splitCategory(cateName: string): { parent: string; child: string } {
    const text = (cateName ?? '').trim();
    if (!text) return { parent: '', child: '' };
    const index = text.search(/[-/]/);
    if (index <= 0) return { parent: text, child: '' };
    return {
        parent: text.substring(0, index).trim(),
        child: text.substring(index + 1).trim(),
    };
}

/** 元 → 分，正整数 */
export function toCents(money: number): number {
    return Math.max(0, Math.round(money * 100));
}

/** 毫秒 → 秒 */
export function toSeconds(timeMs: number): number {
    return Math.floor(timeMs / 1000);
}

/** 备注上限，与 ezBookkeeping `comment` 校验一致 */
export const COMMENT_MAX = 255;

/** reconcile 用的机器可读标记 */
export function billMarker(billId: number): string {
    return `#aa:${billId}`;
}

const MARKER_PATTERN = /#aa:(\d+)/;

/** 从备注里解析 billId（reconcile 用） */
export function parseBillMarker(comment: string | undefined): number | null {
    const match = MARKER_PATTERN.exec(comment ?? '');
    if (!match) return null;
    const value = Number(match[1]);
    return Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * 构建备注：`[标记] 商户 商品 | 备注 | 标签:a,b | 手续费 0.10 #aa:123`
 *
 * 截断先作用于正文，末尾的 `#aa:` 标记永远保留——它是跨设备去重的唯一依据。
 */
export function buildComment(data: BillDataV1): string {
    const mapping = mapBillType(data.type);
    const parts: string[] = [];
    const subject = [data.shopName, data.shopItem].filter((v) => v.length > 0).join(' ');
    if (subject) parts.push(subject);
    if (data.remark) parts.push(data.remark);
    if (data.tags) parts.push(`标签:${data.tags}`);
    if (Math.abs(data.fee) >= 0.005) {
        parts.push(`手续费 ${data.fee.toFixed(2)}`);
    }

    const body = `${mapping.marker}${parts.join(' | ')}`.trim();
    const suffix = ` ${billMarker(data.billId)}`;
    const room = COMMENT_MAX - suffix.length;
    if (body.length <= room) return body + suffix;
    return body.substring(0, Math.max(0, room)).trimEnd() + suffix;
}

const TZ_OFFSETS: Record<string, number> = {
    UTC: 0,
    'Etc/UTC': 0,
    'Asia/Shanghai': 480,
    'Asia/Chongqing': 480,
    'Asia/Hong_Kong': 480,
    'Asia/Taipei': 480,
    'Asia/Singapore': 480,
    'Asia/Tokyo': 540,
    'Asia/Seoul': 540,
    'Europe/London': 0,
    'Europe/Berlin': 60,
    'America/New_York': -300,
    'America/Los_Angeles': -480,
};

/**
 * 时区名 → UTC 偏移分钟。
 *
 * 只覆盖常用时区与两种显式写法；认不出时回落到 +8（本项目主用户在国内），
 * 不因为一个时区名把整批同步挡下来。
 */
export function utcOffsetOf(timezone: string): number {
    const text = (timezone ?? '').trim();
    if (!text) return 480;
    const known = TZ_OFFSETS[text];
    if (typeof known === 'number') return known;

    const explicit = /^(?:UTC|GMT)?([+-])(\d{1,2})(?::?(\d{2}))?$/i.exec(text);
    if (explicit) {
        const sign = explicit[1] === '-' ? -1 : 1;
        const hours = Number(explicit[2]);
        const minutes = Number(explicit[3] ?? '0');
        const total = sign * (hours * 60 + minutes);
        return Math.max(-720, Math.min(840, total));
    }
    return 480;
}
