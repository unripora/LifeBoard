/**
 * 按账户名猜 ezBookkeeping 的账户类型（1–9）。
 *
 * 自动记账只给账户名，不给类型；这里做**宽松关键词匹配**：
 * 命中越具体的规则越优先，全部落空时放到「现金」。
 *
 * 只影响自动新建的账户；已有账户按名字匹配，不会改用户手动调整过的类型。
 */

import type { AccountKind } from '../shared-src/accounts/contract.js';

/** ezBookkeeping 的账户类型（AccountCategory） */
export type AccountCategoryId = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;

interface Rule {
    category: AccountCategoryId;
    keywords: string[];
}

/**
 * 顺序即优先级。
 *
 * 关键先后关系：
 * - 「房贷/借款」等负债先于「银行」；
 * - 「银行理财/余额宝」等投资先于「银行」与「零钱」；
 * - 「储蓄卡」归借记，必须先于「储蓄」；
 * - 「存折」归储蓄，必须先于笼统的「银行」。
 */
const RULES: Rule[] = [
    {
        category: 5,
        keywords: ['房贷', '车贷', '贷款', '助学贷', '经营贷', '消费贷', '负债', '欠款', '借款'],
    },
    {
        category: 6,
        keywords: ['借出', '借给', '应收', '待报销', '报销', '押金', '代垫', '预付'],
    },
    {
        category: 9,
        keywords: ['定期', '存单', '整存', '零存', '存本取息', '教育储蓄', '结构性存款'],
    },
    {
        category: 7,
        keywords: [
            '余额宝', '余利宝', '零钱通', '小金库', '朝朝宝', '平安盈',
            '基金', '股票', '证券', '国债', '债券', '理财', '黄金', '贵金属',
            '期货', 'reits', 'etf', 'qdii', 'fof', '投资', '万能险', '分红险',
        ],
    },
    {
        category: 3,
        keywords: ['信用卡', '花呗', '白条', '月付', '唯品花', '分期乐'],
    },
    {
        category: 2,
        keywords: ['借记', '储蓄卡', '银行卡'],
    },
    {
        category: 8,
        keywords: ['存折', '储蓄', '二类户', '二类账户', '活期'],
    },
    {
        category: 2,
        keywords: ['银行'],
    },
    {
        category: 4,
        keywords: [
            '支付宝', '微信', '零钱', 'qq', '云闪付', '数字人民币', '钱包', '余额',
            '交通卡', '公交卡', '校园卡', '饭卡', '话费', '加油卡', '购物卡',
            '会员卡', '储值', '游戏', 'paypal', '苏宁', '京东',
        ],
    },
    {
        category: 1,
        keywords: ['现金', '备用金', '保险柜', '纸币', '硬币'],
    },
];

/** 去掉空白并转小写，容忍「中信银行 储蓄卡」「QQ 钱包」这类写法 */
function normalize(name: string): string {
    return (name ?? '').replace(/\s+/g, '').toLowerCase();
}

/** 账户名 → 类型；未命中任何关键词时归「现金」 */
export function accountCategoryOf(name: string): AccountCategoryId {
    const text = normalize(name);
    if (!text) return 1;
    for (const rule of RULES) {
        for (const keyword of rule.keywords) {
            if (text.includes(keyword)) return rule.category;
        }
    }
    return 1;
}

/**
 * 有账户镜像时优先按镜像里的账户性质归类，只有普通资产才回落到名称猜测。
 *
 * `credit` → 信用卡（3）、`receivable` → 应收（6）、`payable` → 负债（5）。
 */
export function accountCategoryOfKind(
    name: string,
    kind?: AccountKind,
): AccountCategoryId {
    switch (kind) {
        case 'credit':
            return 3;
        case 'receivable':
            return 6;
        case 'payable':
            return 5;
        default:
            return accountCategoryOf(name);
    }
}
