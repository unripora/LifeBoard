/**
 * 「我的」卡片：可添加到主界面页签的 `linuxdo-profile`。
 *
 * ## 数据从哪来
 *
 * 用户已经在插件自己的沉浸页里登录过，登录 Cookie 存在 WebView 里。卡片先调
 * `ctx.auth.ensureSession()` 把这份登录态搬到插件自己的 HTTP 会话，再依次取：
 *
 * - `/session/current.json` → 我是谁（昵称、头像、信任等级、未读）
 * - `/u/<me>/summary.json` → 浏览统计（读帖数、进过的话题数、阅读时长、访问天数）
 * - `/read.json` → 我最近读过的话题
 *
 * 这些接口匿名访问拿不到内容，所以「未登录」时要如实告诉用户去沉浸页登录，
 * 而不是显示一堆 0。
 *
 * ## 为什么头像走 feed 缩略图
 *
 * 节点协议里的 `image` 是整宽渲染的，塞进卡片会把整行占满；`feed` 的缩略图
 * 固定 44px 方角，正好是头像该有的尺寸，且接受 `https:` 直连、不用转 base64
 * 落盘（单条存储上限 64 KiB，头像 base64 很容易顶到）。
 */

/// <reference path="../types/index.d.ts" />

import { cardGet } from './network.js';
import type { FeedItem, UiNode } from '../types/plugin-contract.js';
import type { ConnectStats } from './connect.js';
import { loadConnectStats, mergeTrustStats } from './connect.js';
import type { CurrentUser, ReadStats, ReadTopic, SiteTotals, TrustRequirement } from './forum.js';
import {
    SITE_URL,
    messageOf,
    numberField,
    parseCurrentUser,
    parseJson,
    parseReadStats,
    parseReadTopics,
    parseSiteTotals,
    parseTrustLevel,
    requirementFraction,
    trustRequirementsOf,
} from './forum.js';

/** 卡片在页签里的稳定标识；改名会让用户已添加的卡片失效 */
export const WIDGET_ID = 'linuxdo-profile';

/** 最近读过的话题条数：再多就要在卡片里滚动，4 条足够看出活跃度 */
const RECENT_LIMIT = 4;

const CACHE_KEY = 'profile.my-cache';

/** 我读过的一条话题（落盘结构，与 ReadTopic 一致，此处仅作缓存标签） */
interface MySnapshot {
    me: CurrentUser;
    /** 当前信任等级；-1 表示站点没告诉我们（`current_user` 不返回该字段） */
    trustLevel: number;
    stats: ReadStats | null;
    /** connect.linux.do 的信任等级周期统计；取不到为 null，进度退回 summary 估算 */
    connect?: ConnectStats | null;
    /** 站点话题/帖子总量，用于把百分比门槛换算成数字；取不到为 null */
    totals: SiteTotals | null;
    topics: ReadTopic[];
    /** 落盘时间（毫秒），卡片据此显示「什么时候读的」 */
    at: number;
}

/** 读「我的」快照缓存；结构不符返回 null */
function readCache(): MySnapshot | null {
    let raw: string | null = null;
    try {
        raw = ctx.storage.get(CACHE_KEY);
    } catch {
        return null;
    }
    if (raw === null) return null;
    const payload = parseJson(raw);
    const me = parseCurrentUser({ current_user: (payload as { me?: unknown } | null)?.me });
    if (me === null) return null;
    const object = payload as {
        trustLevel?: unknown;
        stats?: unknown;
        connect?: unknown;
        totals?: unknown;
        topics?: unknown;
        at?: unknown;
    } | null;
    const stats = object?.stats === null || object?.stats === undefined ? null : (object.stats as ReadStats);
    const connect = object?.connect && typeof object.connect === 'object'
        ? (object.connect as ConnectStats)
        : null;
    const topics = Array.isArray(object?.topics) ? (object.topics as ReadTopic[]) : [];
    const totals = object?.totals === null || object?.totals === undefined ? null : (object.totals as SiteTotals);
    return {
        me,
        trustLevel: numberField(object, 'trustLevel', -1),
        stats,
        connect,
        totals,
        topics,
        at: numberField(object, 'at', 0),
    };
}

/**
 * 取一次「我的」全部数据并落缓存。
 *
 * 流程：同步登录态 → 取当前用户 → 取统计与已读话题（后两者失败不影响卡片主体）。
 * 未登录返回 `'login-required'`，由卡片展示引导；网络失败返回 `'error'`。
 *
 * ## 为什么取数走 `ctx.surface.json` 而不是 `ctx.http`
 *
 * linux.do 由 Cloudflare 守护，`ctx.http` 从宿主进程直连会被判成机器客户端并返回
 * 403（与 Cookie 是否有效无关）。`ctx.surface.json` 让请求在插件自己的沉浸页里
 * 以同源方式发出，带着真实浏览器指纹与 `cf_clearance`，站点会正常返回。
 *
 * 取数统一封装成 [fetchSiteJson]：优先走沉浸页；该能力不可用（老宿主或页面打不开）
 * 时回退到 `ctx.http`，两条路都失败才算整体失败。
 */
/** 同步代际：退出前同步开始时递增，让之前未完成的同步在下一阶段前主动收手 */
let syncGeneration = 0;

export function invalidateInflightSync(): void {
    syncGeneration += 1;
}

export async function loadMe(): Promise<'ok' | 'login-required' | 'error'> {
    const generation = syncGeneration;
    let loggedIn = false;
    try {
        const auth = await ctx.auth.ensureSession({ origin: SITE_URL });
        loggedIn = auth.loggedIn;
        if (!loggedIn) {
            ctx.log.i('LinuxDo', `沉浸页尚未登录：${auth.reason ?? '未知原因'}`);
            return 'login-required';
        }
        ctx.log.i('LinuxDo', `登录态已同步：${auth.cookieNames.join(',')}`);
    } catch (error) {
        ctx.log.w('LinuxDo', `同步登录态失败：${messageOf(error)}`);
        // 同步失败不代表一定没登录（旧版本宿主没有该能力），继续尝试取数据
        loggedIn = true;
    }

    let me: CurrentUser | null = null;
    try {
        const payload = await fetchSiteJson(`${SITE_URL}/session/current.json`);
        if (payload !== null) me = parseCurrentUser(payload);
    } catch (error) {
        ctx.log.w('LinuxDo', `读取当前用户失败：${messageOf(error)}`);
        return 'error';
    }
    if (me === null) {
        // 已登录却拿不到当前用户：多半是 Cookie 失效，按需要重新登录处理
        ctx.log.w('LinuxDo', `未取到当前用户（loggedIn=${loggedIn}），Cookie 可能已失效`);
        return loggedIn ? 'login-required' : 'error';
    }
    // 容器已进入退出前同步：这次旧同步不再继续发后续请求，避免页面关闭后误开临时页
    if (generation !== syncGeneration) return 'error';

    let stats: ReadStats | null = null;
    let connect: ConnectStats | null = null;
    let topics: ReadTopic[] = [];
    let totals: SiteTotals | null = null;
    // 主来源：`/session/current.json` 的 current_user.trust_level（多数站点都有）；
    // summary 只是回退，不能反过来覆盖已知值
    let trustLevel = me.trustLevel;
    const encoded = encodeURIComponent(me.username);
    const previous = readCache();
    const sameUser = previous !== null && previous.me.username === me.username;
    // 四个接口互不依赖，并行取以缩短退出前同步等待时间
    const [summaryRes, aboutRes, readRes, connectRes] = await Promise.allSettled([
        fetchSiteJson(`${SITE_URL}/u/${encoded}/summary.json`),
        fetchSiteJson(`${SITE_URL}/about.json`),
        fetchSiteJson(`${SITE_URL}/read.json`),
        loadConnectStats(),
    ]);
    if (summaryRes.status === 'fulfilled' && summaryRes.value !== null) {
        stats = parseReadStats(summaryRes.value);
        const fromSummary = parseTrustLevel(summaryRes.value);
        if (trustLevel < 0 && fromSummary >= 0) trustLevel = fromSummary;
    } else if (summaryRes.status === 'rejected') {
        ctx.log.w('LinuxDo', `读取阅读统计失败：${messageOf(summaryRes.reason)}`);
    }
    if (aboutRes.status === 'fulfilled' && aboutRes.value !== null) {
        totals = parseSiteTotals(aboutRes.value);
    } else if (aboutRes.status === 'rejected') {
        ctx.log.w('LinuxDo', `读取站点总量失败：${messageOf(aboutRes.reason)}`);
    }
    if (readRes.status === 'fulfilled' && readRes.value !== null) {
        topics = parseReadTopics(readRes.value, RECENT_LIMIT);
    } else if (readRes.status === 'rejected') {
        ctx.log.w('LinuxDo', `读取已读话题失败：${messageOf(readRes.reason)}`);
    }
    if (connectRes.status === 'fulfilled') {
        connect = connectRes.value ?? (sameUser ? previous.connect ?? null : null);
    } else {
        connect = sameUser ? previous.connect ?? null : null;
        ctx.log.w('LinuxDo', `读取信任等级周期统计失败：${messageOf(connectRes.reason)}`);
    }

    try {
        ctx.storage.set(
            CACHE_KEY,
            JSON.stringify({ me, trustLevel, stats, connect, totals, topics, at: Date.now() } satisfies MySnapshot),
        );
    } catch (error) {
        ctx.log.w('LinuxDo', `我的资料缓存写入失败：${messageOf(error)}`);
    }
    return 'ok';
}

/**
 * 沉浸页登录/浏览时把页面读到的数据写进缓存，插件卡片直接读。
 *
 * ## 为什么要让页面来写
 *
 * 页面与站点同源，`/session/current.json`、`/u/<me>/summary.json`、`/about.json`、
 * `/read.json` 都是它日常浏览时顺手就能拿到的；等用户回到卡片再触发一次跨进程
 * 取数，既慢又容易被 Cloudflare 判成机器客户端。因此取数前移到页面，插件侧只
 * 负责「校验 + 落盘」，卡片读缓存即可。
 *
 * 页面传来的只是原始用户信息与统计；信任等级必须在插件侧用 [parseTrustLevel]
 * 从「带 user 段的对象」里取，页面传 `{ trustLevel }` 或 `{ user: { trust_level } }`
 * 两种形状都收。
 *
 * @returns 落盘成功返回 true；形状不合法返回 false，由页面自行忽略
 */
export function saveMe(payload: unknown): boolean {
    if (payload === null || typeof payload !== 'object') return false;
    const object = payload as Record<string, unknown>;
    const me = parseCurrentUser({ current_user: object.me });
    if (me === null) return false;
    let trustLevel = parseTrustLevel(object);
    if (trustLevel < 0) trustLevel = numberField(object, 'trustLevel', -1);
    if (trustLevel > 4) trustLevel = -1;
    const previous = readCache();
    const sameUser = previous !== null && previous.me.username === me.username;
    const stats = parseReadStats(object) ?? (sameUser ? previous.stats : null);
    const connect = (object.connect && typeof object.connect === 'object'
        ? object.connect as ConnectStats
        : null) ?? (sameUser ? previous.connect ?? null : null);
    const totals = parseSiteTotals(payload) ?? (sameUser ? previous.totals : null);
    const topics = parseReadTopics(object, RECENT_LIMIT);
    const at = numberField(object, 'at', 0) || Date.now();
    const snapshot: MySnapshot = { me, trustLevel, stats, connect, totals, topics, at };
    try {
        ctx.storage.set(CACHE_KEY, JSON.stringify(snapshot));
    } catch (error) {
        ctx.log.w('LinuxDo', `页面数据落盘失败：${messageOf(error)}`);
        return false;
    }
    ctx.log.i('LinuxDo', `页面数据已写入缓存：@${me.username} L${trustLevel}`);
    return true;
}

/**
 * 取一个站点 JSON 接口：优先沉浸页同源 GET，失败回退 `ctx.http`。
 *
 * @returns 解析后的 JSON；两条路都拿不到返回 null
 */
async function fetchSiteJson(url: string): Promise<unknown | null> {
    try {
        // 同源请求带真实浏览器指纹，能过 Cloudflare
        return await ctx.surface.json({ url });
    } catch {
        ctx.log.w('LinuxDo', '沉浸页取数失败，回退卡片 HTTP');
    }
    try {
        const res = await cardGet(url);
        if (res.ok) return res.json ?? parseJson(res.body);
        ctx.log.w('LinuxDo', `资料卡 HTTP ${res.status}`);
    } catch {
        ctx.log.w('LinuxDo', '资料卡 HTTP 请求失败');
    }
    return null;
}

/** 大数字按「万」收口，卡片一行放得下 */
function formatCount(value: number): string {
    if (value < 10000) return String(value);
    return `${(value / 10000).toFixed(1)}万`;
}

/** 阅读时长：不足 1 小时按分钟，超过按「x 小时 y 分」 */
function durationText(seconds: number): string {
    if (seconds <= 0) return '0 分钟';
    const minutes = Math.round(seconds / 60);
    if (minutes < 60) return `${minutes} 分钟`;
    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;
    return rest === 0 ? `${hours} 小时` : `${hours} 小时 ${rest} 分`;
}

/** 日期只到天：精确到分对这张卡片没有信息量 */
function dateText(ms: number): string {
    if (ms <= 0) return '';
    const pad = (value: number) => (value < 10 ? `0${value}` : String(value));
    const date = new Date(ms);
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** 头像 + 昵称 / @用户名：缩略图容器自带尺寸，文本堆在右侧 */
function identOf(me: CurrentUser): UiNode {
    const parts: string[] = [`@${me.username}`];
    if (me.unreadNotifications > 0) parts.push(`${me.unreadNotifications} 条未读`);
    const item: FeedItem = {
        id: 'me',
        title: me.name.length > 0 ? me.name : `@${me.username}`,
        subtitle: parts.join(' · '),
        thumbnailUri: me.avatar,
    };
    return { type: 'feed', feedItems: [item] };
}

/** 浏览统计：读帖 / 进过话题 / 阅读时长 / 访问天数 */
function statsOf(stats: ReadStats): UiNode {
    return {
        type: 'row',
        spacing: 'compact',
        children: [
            { type: 'statusCard', label: '读过帖子', value: formatCount(stats.postsRead) },
            { type: 'statusCard', label: '进过话题', value: formatCount(stats.topicsEntered) },
            { type: 'statusCard', label: '阅读时长', value: durationText(stats.timeReadSeconds) },
            { type: 'statusCard', label: '访问天数', value: `${stats.daysVisited} 天` },
        ],
    };
}

/** 信任等级文案：站点没给就显示「—」，不能拿 0 充当 L0 */
function trustLabelOf(level: number): string {
    return level >= 0 ? `L${level}` : '—';
}

/** 一条升级条件的进度条：valueText 形如「10/15 天」 */
function requirementNode(item: TrustRequirement): UiNode {
    const done = item.required !== null && item.current >= item.required;
    const valueText = item.required === null
        ? `${item.current} ${item.unit}`
        : `${Math.min(item.current, item.required)}/${item.required} ${item.unit}`;
    return {
        type: 'progress',
        fraction: requirementFraction(item),
        label: item.label,
        valueText,
        tone: done ? 'ok' : 'neutral',
    };
}

/** 一组条件里已完成几项 / 共几项，折叠后也能一眼看到进度 */
function summaryOf(items: TrustRequirement[]): string {
    let done = 0;
    for (const item of items) {
        if (item.required !== null && item.current >= item.required) done += 1;
    }
    return `${done}/${items.length} 项达成`;
}

/**
 * 升级进度节点：Lv0→Lv1、Lv1→Lv2、Lv2→Lv3 各自一组条件。
 *
 * 当前这一级展开、后续等级折叠；每一组里逐项给出「已完成/门槛」的进度条。
 */
function trustNodes(snapshot: MySnapshot): UiNode[] {
    const level = snapshot.trustLevel;
    if (level < 0) {
        return [{ type: 'text', body: '信任等级未知：进入沉浸页登录，浏览时会自动同步统计', emphasis: 'caption', card: false }];
    }
    if (level >= 3) {
        return [{ type: 'text', body: 'Lv3 及以上由站点管理员依据社区贡献授予，没有固定门槛', emphasis: 'caption', card: false }];
    }
    const trustStats = mergeTrustStats(snapshot.stats, snapshot.connect);
    const requirements = trustRequirementsOf(level, trustStats, snapshot.totals);
    if (requirements.length === 0) {
        return [{ type: 'text', body: `升级至 Lv${level + 1} 的进度暂不可用`, emphasis: 'caption', card: false }];
    }
    const source = snapshot.connect
        ? `近 ${snapshot.connect.timePeriod} 天周期，门槛按站点默认估算`
        : '门槛按站点默认估算';
    const nodes: UiNode[] = [
        {
            type: 'collapsible',
            title: `升级至 Lv${level + 1}（当前 Lv${level}，${source}）`,
            summary: summaryOf(requirements),
            collapsed: false,
            children: requirements.map(requirementNode),
        },
    ];
    // 顺带把后续等级的固定门槛也列出来，用户能看到「接下来还要做什么」
    for (let next = level + 1; next < 3; next += 1) {
        const items = trustRequirementsOf(next, trustStats, snapshot.totals);
        if (items.length === 0) continue;
        nodes.push({
            type: 'collapsible',
            title: `升级至 Lv${next + 1}`,
            summary: summaryOf(items),
            collapsed: true,
            children: items.map(requirementNode),
        });
    }
    return nodes;
}

/** 账号信息：取不到的整行不渲染 */
function extraOf(me: CurrentUser, snapshot: MySnapshot): Array<{ key: string; value: string }> {
    const rows: Array<{ key: string; value: string }> = [];
    rows.push({ key: '信任等级', value: trustLabelOf(snapshot.trustLevel) });
    const stats = snapshot.stats;
    if (stats !== null) {
        rows.push({ key: '发帖 / 回复', value: `${stats.topicCount} / ${stats.postCount}` });
        rows.push({ key: '获赞 / 点赞', value: `${stats.likesReceived} / ${stats.likesGiven}` });
    }
    const at = dateText(snapshot.at);
    if (at.length > 0) rows.push({ key: '统计时间', value: at });
    return rows;
}

/** 最近读过的话题：点一行直接进沉浸页对应楼层 */
function recentOf(topics: ReadTopic[]): UiNode {
    const items: FeedItem[] = topics.map((topic) => ({
        id: String(topic.id),
        title: topic.title,
        subtitle: `${topic.replies} 回复`,
        timestamp: topic.lastReadAt > 0 ? topic.lastReadAt : undefined,
        launchRoute: `/t/${topic.id}`,
    }));
    return { type: 'feed', feedItems: items, emptyHint: '还没有已读记录，去沉浸页逛逛' };
}

/** 已登录：只保留进入个人主页；资料统计由沉浸页加载、刷新、最小化/退出时自动同步 */
function actionsOf(username: string): UiNode {
    return {
        type: 'row',
        spacing: 'compact',
        children: [
            { type: 'button', label: '我的主页', launch: 'surface', launchRoute: `/u/${username}` },
        ],
    };
}

/** 未登录引导：先开沉浸页登录，登录后浏览时自动把统计写进缓存，回来自动可见 */
function loginNodes(): UiNode[] {
    return [
        {
            type: 'text',
            body: '进入沉浸页登录一次即可：浏览时页面会自己把统计写进缓存，这张卡片直接读取。',
            emphasis: 'caption',
            card: false,
        },
        {
            type: 'row',
            spacing: 'compact',
            children: [
                { type: 'button', label: '去登录', launch: 'surface', primary: true, launchRoute: '/' },
            ],
        },
    ];
}

/**
 * 「我的」卡片节点树：有缓存、未登录、未读到三种形态。
 *
 * 声明 `widget` 意味着用户可把它加到主界面页签；未登录时也保留一张卡，
 * 否则用户加了页签后什么都看不到，只会以为插件坏了。
 */
export function profileCard(): UiNode {
    const cache = readCache();
    let children: UiNode[];
    if (cache !== null) {
        children = [
            identOf(cache.me),
            ...(cache.stats !== null ? [statsOf(cache.stats)] : []),
            { type: 'keyValue', entries: extraOf(cache.me, cache) },
            ...trustNodes(cache),
            recentOf(cache.topics),
            actionsOf(cache.me.username),
        ];
    } else {
        children = loginNodes();
    }
    return {
        type: 'column',
        card: true,
        title: '我的',
        spacing: 'compact',
        widget: { id: WIDGET_ID, title: '我的', size: 'large' },
        children,
    };
}
