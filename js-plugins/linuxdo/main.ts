/**
 * LINUX DO 插件：详情页话题卡片 + 资料卡 + 沉浸式站点入口。
 *
 * 分工：插件卡片只做「最新 / 热门」两栏速览与一张用户资料卡，完整交互
 * （楼层、发帖、登录）全部交给沉浸页，两端复用同一份站点实现，避免插件里
 * 再维护一套 Discourse 客户端。站点域名只出现在本文件、`forum.ts` 与 manifest
 * 的 httpAllowlist 里，不写进宿主代码。
 *
 * 构建与打包：在 js-plugins 目录执行 `npm run package:linuxdo`。
 */

/// <reference path="../types/index.d.ts" />

import type { ActionResult, FetchResult, FeedItem, PluginHealth, UiNode, WebPageOptions, WebPageResult } from '../types/plugin-contract.js';
import { cardGet, networkPanel, toggle, TOGGLE } from './network.js';
import type { TopicSummary } from './forum.js';
import { SITE_URL, messageOf, parseJson, parseTopics } from './forum.js';
import { loadMe, invalidateInflightSync, profileCard, saveMe } from './profile.js';

/** 列表数据来源：latest 公开只读，top 按周热度 */
type Tab = 'latest' | 'top';

/** 卡片一次展示的条数：卡片高度有限，下拉加载交给沉浸页 */
const PAGE_SIZE = 8;

/** 动作 ID：与 manifest.actions 保持一致 */
const ACTION_OPEN = 'open';
const ACTION_TAB = 'tab';
const ACTION_REFRESH = 'refresh';
/** 沉浸页登录/浏览后，把页面读到的统计写回插件缓存 */
const ACTION_PROFILE_SYNC = 'profile-sync';
/**
 * 宿主在沉浸页生命周期变化（加载/刷新完成、最小化、退出前）时触发的内部动作。
 * 不出现在 manifest.actions 的 UI 列表里；插件只在沉浸页已有活跃页面时同步，不另开网页。
 */
const ACTION_SURFACE_LIFECYCLE = 'surface-lifecycle';

/** 允许的沉浸页生命周期事件；其它值忽略 */
const SURFACE_LIFECYCLE_EVENTS = new Set(['loaded', 'minimized', 'closing']);

/** 当前 tab 的持久化 key：用户切到热门后重开详情页仍停在热门 */
const TAB_KEY = 'view.tab';
const TOPIC_KEY_PREFIX = 'cache.topics.';

/** 动作目录，与 manifest.actions 保持一致 */
export const ACTIONS = [
    { id: ACTION_OPEN, name: '查看话题' },
    { id: ACTION_TAB, name: '切换列表' },
    { id: TOGGLE, name: '切换卡片加密解析' },
    { id: ACTION_REFRESH, name: '刷新' },
] as const;

/** 列表地址：latest 取最新，top 取周热度 */
function listUrl(tab: Tab): string {
    return tab === 'top'
        ? 'https://linux.do/top.json?period=weekly'
        : 'https://linux.do/latest.json';
}

/** 缓存读写：失败一律当作没有缓存，不影响请求主流程 */
function readCache(tab: Tab): TopicSummary[] | null {
    try {
        const raw = ctx.storage.get(TOPIC_KEY_PREFIX + tab);
        if (raw === null) return null;
        const payload = parseJson(raw);
        return Array.isArray(payload) ? (payload as TopicSummary[]) : null;
    } catch {
        return null;
    }
}

/** 刷新结果随本次界面返回，重开详情时只显示缓存状态。 */
async function loadTopics(tab: Tab): Promise<string> {
    try {
        const res = await cardGet(listUrl(tab));
        const route = res.dnsMode === 'ech'
            ? ' · ECH'
            : res.dnsMode === 'proxy' ? ' · 代理' : '';
        if (!res.ok) return `HTTP ${res.status}${route}`;
        const topics = parseTopics(res.json ?? parseJson(res.body), PAGE_SIZE);
        if (!topics.length) return `未取得话题${route}`;
        try {
            ctx.storage.set(TOPIC_KEY_PREFIX + tab, JSON.stringify(topics));
        } catch {
            return '缓存写入失败';
        }
        return `已更新${route}`;
    } catch {
        const kind = ctx.http.lastError?.();
        return kind === 'dns' ? '解析失败' : kind === 'timeout' ? '超时' : kind === 'tls' ? 'TLS 失败' : '请求失败';
    }
}

/** 话题行；点击回传 `open` + 话题 id，由详情页路由到沉浸页 */
function feedOf(topics: TopicSummary[]): UiNode {
    const items: FeedItem[] = topics.map((topic) => {
        const parts: string[] = [];
        if (topic.author.length > 0) parts.push(topic.author);
        parts.push(`${topic.replies} 回复`);
        return {
            id: String(topic.id),
            title: topic.title,
            subtitle: parts.join(' · '),
            timestamp: topic.createdAt > 0 ? topic.createdAt : undefined,
            actionId: ACTION_OPEN,
            payload: String(topic.id),
            // 宿主把它透传给 webPage({ route })，拼地址仍由插件负责
            launchRoute: `/t/${topic.id}`,
        };
    });
    return { type: 'feed', feedItems: items, emptyHint: '暂无话题，下拉刷新或进入沉浸页查看' };
}

/** 最新 / 热门两栏：就地切换，不整页重绘 */
function tabsOf(latest: TopicSummary[] | null, top: TopicSummary[] | null): UiNode {
    const children: UiNode[] = [
        { type: 'column', title: '最新', card: false, children: [feedOf(latest ?? [])] },
        { type: 'column', title: '热门', card: false, children: [feedOf(top ?? [])] },
    ];
    return { type: 'tabs', children };
}

/** 详情页节点树：入口按钮 + 资料卡 + 话题卡片 */
function buildRoot(status?: string[]): UiNode {
    const latest = readCache('latest');
    const top = readCache('top');
    return {
        type: 'column',
        spacing: 'normal',
        children: [
            {
                type: 'row',
                children: [
                    // launch:'surface' 由宿主直接开沉浸页，不回调 onAction
                    { type: 'button', label: '进入 LINUX DO', launch: 'surface', primary: true },
                    { type: 'button', label: '刷新', actionId: ACTION_REFRESH },
                ],
            },
            // 资料卡自带 widget 标记，可直接加到主界面页签
            profileCard(),
            {
                type: 'column',
                card: true,
                title: '社区话题',
                // 带 widget 的卡片可直接加到主界面页签，与详情页共用同一棵子树
                widget: { id: 'linuxdo-topics', title: '社区话题', size: 'large' },
                children: [tabsOf(latest, top), {
                    type: 'text', emphasis: 'caption', card: false,
                    body: status ? ['最新', '热门'].map((name, i) => {
                        const cached = i === 0 ? latest : top;
                        const hint = !status[i].startsWith('已更新') && cached?.length ? '（缓存）' : '';
                        return `${name} ${status[i]}${hint}`;
                    }).join(' / ') : latest || top ? '显示上次缓存，点刷新获取最新数据' : '点刷新加载话题',
                }],
            },
            networkPanel(),
        ],
    };
}

/** 详情页：先铺缓存，宿主随后可触发刷新拉取最新 */
export function detailUi(): UiNode {
    return buildRoot();
}

/** 动作入口：切 tab、刷新、资料卡；话题点击由 `launchRoute` 交给宿主，不进这里 */
export async function onAction(actionId: string, value?: string): Promise<ActionResult> {
    if (actionId === TOGGLE) {
        const error = toggle();
        return error ? { type: 'showMessage', text: error } : { type: 'refreshUi', root: buildRoot() };
    }
    if (actionId === ACTION_REFRESH) {
        // 卡片内的 tabs 由宿主就地切换，不会自动发 tab 动作。两栏分别保留失败前的缓存。
        const status = await Promise.all([loadTopics('latest'), loadTopics('top')]);
        return { type: 'refreshUi', root: buildRoot(status) };
    }
    if (actionId === ACTION_SURFACE_LIFECYCLE) {
        const event = value ?? '';
        if (SURFACE_LIFECYCLE_EVENTS.has(event)) {
            // 退出前同步优先：让仍在途的旧同步停在当前阶段，不继续向即将关闭的页面取数
            if (event === 'closing') invalidateInflightSync();
            // 只在沉浸页仍存活时同步资料缓存；失败静默，不打扰用户浏览或退出
            await loadMe();
        }
        return { type: 'noop' };
    }
    if (actionId === ACTION_PROFILE_SYNC) {
        // 后台补缓存：成功与否都不扰动界面，失败只落日志
        saveMe(value === undefined ? null : parseJson(value));
        return { type: 'noop' };
    }
    if (actionId === ACTION_TAB) {
        const next: Tab = value === 'top' ? 'top' : 'latest';
        try {
            ctx.storage.set(TAB_KEY, next);
        } catch (error) {
            ctx.log.w('LinuxDo', `列表选择落盘失败：${messageOf(error)}`);
        }
        if (readCache(next) === null) await loadTopics(next);
        return { type: 'refreshUi', root: buildRoot() };
    }
    if (actionId === ACTION_OPEN) {
        // 正常路径由行上的 launchRoute 交给宿主开窗；走到这里说明宿主不支持站内位置，
        // 退回提示而不是假装成功。
        return { type: 'showMessage', text: '当前版本宿主不支持直接打开话题，请进入沉浸页浏览' };
    }
    return { type: 'noop' };
}

/**
 * 沉浸页地址：`route` 是宿主透传的站内位置（本插件用 `/t/<id>`）。
 *
 * 无法识别的位置退回首页，不报错——宿主点击多条之后可能出现旧缓存里的路由，
 * 打不开就回首页比显示错误更有用。
 */
export async function webPage(options: WebPageOptions): Promise<WebPageResult> {
    const route = typeof options.route === 'string' ? options.route : '';
    if (route.charAt(0) === '/' && route.indexOf('//') < 0) {
        return { external: `${SITE_URL}${route}` };
    }
    return { external: SITE_URL };
}

/** 本插件不参与定时采集：社区内容是实时浏览，不需要落指标 */
export function fetch(_date: string): FetchResult {
    return { status: 'empty', reason: 'LINUX DO 为浏览型插件，不采集指标' };
}

export function health(): PluginHealth {
    return { status: 'healthy' };
}
