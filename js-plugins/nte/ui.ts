// 详情页：把一份「视图数据」翻译成宿主节点树。
//
// 这一层只做展示映射，不发请求、不读存储——main.ts 负责把数据凑齐再交进来。
// 这样界面上任何一块想改，都不用碰协议与状态机。
//
// ## 布局取舍
//
// 主卡片（带 widget）只放「一眼想看的东西」：三个指标 + 签到状态。
// 操作按钮、补签额度、说明文字都放到第二张卡：那张卡在页签里不会被渲染，
// 所以按钮不会挤进主界面卡片。

/// <reference path="../types/index.d.ts" />

import type { UiNode } from '../types/plugin-contract.js';
import { clockOf } from './util.js';

export interface MetricView {
    value: number;
    max: number | null;
}

export interface SignView {
    todaySign: boolean;
    days: number;
    resignCnt: number;
    resignLimit: number;
    coin: number;
    cost: number;
    reward: string;
}

export interface NteView {
    loggedIn: boolean;
    accountName: string;
    roleName: string;
    updatedAt: number;
    stamina: MetricView | null;
    city: MetricView | null;
    activity: MetricView | null;
    weekly: number | null;
    sign: SignView | null;
    autoSign: boolean;
    /** 上一次动作的结果（签到成功、已刷新之类），显示在操作卡里 */
    note: string;
    /** 最近一次失败的原因；为空表示没有错误 */
    error: string;
}

function ratio(metric: MetricView): number {
    if (!metric.max || metric.max <= 0) return 0;
    const r = metric.value / metric.max;
    return r < 0 ? 0 : r > 1 ? 1 : r;
}

function metricCard(label: string, metric: MetricView | null): UiNode {
    if (!metric) {
        return { type: 'statusCard', label, value: '—', detail: '未采集', tone: 'neutral' };
    }
    const head = String(metric.value);
    const detail = metric.max != null ? '上限 ' + metric.max : '上限未知';
    const tone: 'ok' | 'warn' | 'error' | 'neutral' =
        ratio(metric) <= 0.1 ? 'error' : ratio(metric) <= 0.35 ? 'warn' : 'ok';
    return { type: 'statusCard', label, value: head, detail, tone };
}

/** 主卡片：可添加到主界面页签 */
function dailyCard(view: NteView): UiNode {
    const children: UiNode[] = [
        {
            type: 'grid',
            columns: 3,
            spacing: 'compact',
            children: [
                metricCard('本性像素', view.stamina),
                metricCard('都市活力', view.city),
                metricCard('活跃度', view.activity),
            ],
        },
    ];

    const entries: Array<{ key: string; value: string; tone?: 'ok' | 'warn' | 'error' | 'neutral' }> = [];
    if (view.sign) {
        entries.push({
            key: '今日签到',
            value: view.sign.todaySign ? '已签 · 累计 ' + view.sign.days + ' 天' : '未签 · 累计 ' + view.sign.days + ' 天',
            tone: view.sign.todaySign ? 'ok' : 'warn',
        });
        if (view.sign.reward) entries.push({ key: '今日奖励', value: view.sign.reward });
    } else {
        entries.push({ key: '今日签到', value: '状态未知，点下方「刷新」' });
    }
    if (view.weekly != null) {
        entries.push({ key: '周本剩余', value: view.weekly + ' / 3 次' });
    }
    children.push({ type: 'keyValue', entries });

    const footer = [view.roleName || '异环角色', view.updatedAt ? '更新于 ' + clockOf(view.updatedAt) : '尚未采集']
        .filter(Boolean)
        .join(' · ');
    children.push({ type: 'text', body: footer, emphasis: 'caption', card: false });

    return {
        type: 'column',
        card: true,
        title: '今日状态',
        spacing: 'compact',
        widget: { id: 'nte-daily', title: '异环日常', size: 'large' },
        children,
    };
}

function actionCard(view: NteView): UiNode {
    const sign = view.sign;
    const children: UiNode[] = [
        {
            type: 'row',
            spacing: 'compact',
            children: [
                { type: 'button', label: '刷新', actionId: 'refresh' },
                {
                    type: 'button',
                    label: sign && sign.todaySign ? '已签到' : '一键签到',
                    actionId: 'sign',
                    primary: true,
                    enabled: !(sign && sign.todaySign),
                },
                { type: 'button', label: '补投递', actionId: 'deliver' },
            ],
        },
        {
            type: 'toggle',
            actionId: 'auto_sign',
            label: '每日采集时自动签到',
            checked: view.autoSign,
        },
    ];

    if (view.note) {
        children.push({ type: 'text', card: false, emphasis: 'caption', tone: 'ok', body: view.note });
    }
    if (view.error) {
        children.push({ type: 'text', card: false, emphasis: 'caption', tone: 'warn', body: view.error });
    }

    if (sign) {
        children.push({
            type: 'keyValue',
            entries: [
                { key: '累计签到', value: sign.days + ' 天' },
                { key: '可补签', value: sign.resignCnt + ' / ' + sign.resignLimit + ' 次' },
                { key: '呗果', value: String(sign.coin) + (sign.cost > 0 ? '（补签消耗 ' + sign.cost + '）' : '') },
            ],
        });
    }

    children.push({
        type: 'text',
        card: false,
        emphasis: 'caption',
        body: '签到奖励走游戏内邮箱，不进背包：签完完全退出游戏再进，邮箱才会刷新。签到只发奖励、不改角色数据，重复点不会重复发奖。',
    });

    return {
        type: 'column',
        card: true,
        title: '签到',
        spacing: 'compact',
        widget: { id: 'nte-sign', title: '签到', size: 'large' },
        children,
    };
}

function guestCard(view: NteView): UiNode {
    return {
        type: 'column',
        card: true,
        title: '还没有登录',
        widget: { id: 'nte-sign', title: '签到', size: 'large' },
        children: [
            {
                type: 'text',
                card: false,
                body: '点右上角的「登录」，用手机号 + 短信验证码完成授权。凭证只存在本机加密凭据槽里，不会上传。',
            },
            {
                type: 'text',
                card: false,
                emphasis: 'caption',
                tone: 'warn',
                body: '注意：同一个账号在官方「塔吉多」App 登录后，这里的凭证会立刻失效（接口返回 402），核对完数据回来需要重新授权。',
            },
        ],
    };
}

function aboutCard(view: NteView): UiNode {
    const lines: string[] = [
        '只支持一个账号：插件凭据槽一组，多账号需要装多份插件。',
        '只采当前快照：异环接口没有历史数据，回补过去日期会显示「无记录」。',
        '自动签到默认关闭，打开后仍会在服务端「今日已签」时跳过，不会重复提交。',
        '奖励投递（autoBindGameRole）可重复调用，不消耗任何资源；签到成功已自动投一次，邮箱仍空时再点「补投递」。',
        '周本次数是存档字段：本周没进过游戏、或刚打完还在游戏里时，接口不下发这个键，界面显示「—」。',
    ];
    if (view.error) lines.unshift('最近一次失败：' + view.error);

    return {
        type: 'collapsible',
        title: '说明与已知限制',
        collapsed: true,
        summary: view.loggedIn ? view.accountName : '',
        children: lines.map((line) => ({
            type: 'text' as const,
            card: false,
            emphasis: 'caption' as const,
            body: line,
        })),
    };
}

export function buildDetail(view: NteView): UiNode[] {
    if (!view.loggedIn) return [guestCard(view), aboutCard(view)];
    return [dailyCard(view), actionCard(view), aboutCard(view)];
}
