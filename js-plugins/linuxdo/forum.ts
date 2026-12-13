/**
 * LINUX DO 站点 JSON → 插件数据结构。
 *
 * 话题列表、用户资料、用户近期话题三个接口的字段解析都放这里：它们共用同一套
 * 「字段缺失取默认值、类型不对就跳过」的容错规则，分散到各处一定会漏。
 *
 * 站点根地址也只在这里定义一次；manifest 的 httpAllowlist 是同一份白名单。
 */

/// <reference path="../types/index.d.ts" />

/** 站点根地址：只在 manifest 白名单内，宿主不拼任何路径 */
export const SITE_URL = 'https://linux.do';

/** 列表里一条话题的摘要 */
export interface TopicSummary {
    id: number;
    title: string;
    author: string;
    replies: number;
    createdAt: number;
}

/** `/u/<name>.json` 压平后的资料，字段名对齐卡片要展示的内容 */
export interface UserProfile {
    username: string;
    name: string;
    title: string;
    avatar: string;
    /** 创建过的话题数 */
    topics: number;
    /** 回复数 */
    posts: number;
    /** 收到的赞 */
    likes: number;
    trust: number;
    badges: string[];
    /** 加入时间（Unix 毫秒）；取不到为 0 */
    joinedAt: number;
}

/**
 * 当前登录账号的概要（`/session/current.json`）。
 *
 * 只有登录态就绪时该接口才返回内容；匿名访问时 `current_user` 为空。
 * `current_user.trust_level` 在多数站点可用，取不到时回退
 * `/u/<name>/summary.json`（见 [parseTrustLevel]）。
 */
export interface CurrentUser {
    id: number;
    username: string;
    name: string;
    avatar: string;
    /** 未读通知数；未知为 0 */
    unreadNotifications: number;
    /** 信任等级；-1 表示站点没给（此时回退 summary 接口） */
    trustLevel: number;
}

/**
 * 「我的」阅读统计（`/u/<me>/summary.json` 的 `summary` 段）。
 *
 * 这些字段只有本人可见，匿名访问拿不到——正是需要登录态的原因。
 */
export interface ReadStats {
    /** 浏览过的帖子数 */
    postsRead: number;
    /** 进入过的话题数 */
    topicsEntered: number;
    /** 累计阅读时长（秒） */
    timeReadSeconds: number;
    /** 访问天数 */
    daysVisited: number;
    /** 已读帖子 / 可读帖子，用于「已读进度」 */
    postsReadCount: number;
    /** 发出的回复数 */
    postCount: number;
    /** 创建的话题数 */
    topicCount: number;
    /** 获赞数 */
    likesReceived: number;
    /** 给出的赞数 */
    likesGiven: number;
}

/**
 * 我读过的话题（`/read.json`）。
 *
 * 行结构与列表接口不同：直接给 `topic_id` 与 `title`，没有 posters 表。
 */
export interface ReadTopic {
    id: number;
    title: string;
    /** 最后阅读时间（Unix 毫秒）；取不到为 0 */
    lastReadAt: number;
    /** 该话题的总回复数；取不到为 0 */
    replies: number;
}

/**
 * 信任等级的一条升级条件。
 *
 * 分绝对值与百分比两类：绝对值直接拿 `summary` 的计数比对，百分比需要站点
 * 总量（`/about.json` 的 `topic_count`/`post_count`）才能算，取不到时给 null。
 */
export interface TrustRequirement {
    /** 条件名，如「访问天数」 */
    label: string;
    /** 已经达到的数量 */
    current: number;
    /** 门槛数量；null 表示缺站点总量，无法判定 */
    required: number | null;
    /** 条件的展示单位：天 / 个话题 / 篇帖子 / 分钟 / 次 */
    unit: string;
}

/**
 * 站点固定展示的信任等级门槛（Discourse 默认规则）。
 *
 * 站点不下发可量化的升级条件（`trust_level_hint` 只有一句文字），所以按默认规则
 * 本地算完成度。百分比条件（浏览 25% 话题等）需要有站点总量才能断定，
 * 缺总量时该项 `required` 为 null，卡片只显示进度不显示分数线。
 */

/**
 * Discourse 默认的 Lv1/Lv2/Lv3 阈值。
 *
 * - `days`：访问天数
 * - `topicsPct`：浏览话题占站点话题总量的比例（0 表示这项不要求，或为绝对值）
 * - `topicsAbs`：浏览话题的绝对下限
 * - `postsPct`：阅读帖子占站点帖子总量的比例
 * - `postsAbs`：阅读帖子的绝对下限
 * - `replies`：回复数下限（官方按「回复过的话题数」统计，这里的 `post_count` 近似）
 * - `topicsCreated`：发布话题数下限
 * - `likesReceived` / `likesGiven`：收到的赞 / 给出的赞
 *
 * 数值取自 Discourse 官方默认（`trust_level.rb`）；站点若自定义门槛，实际以站方为准。
 */
interface TrustRule {
    days: number;
    topicsAbs: number;
    topicsPct: number;
    postsAbs: number;
    postsPct: number;
    replies: number;
    topicsCreated: number;
    likesReceived: number;
    likesGiven: number;
}

/** 升到目标等级的门槛；Lv1 用 linux.do 站点提示的绝对值，Lv3 起部分改为百分比 */
const TRUST_RULES: Record<number, TrustRule> = {
    // Lv1：站点 trust_level_hint 明确给出的「访问 15 天、浏览 20 个话题、阅读 100 篇帖子」
    1: {
        days: 15,
        topicsAbs: 20,
        topicsPct: 0,
        postsAbs: 100,
        postsPct: 0,
        replies: 0,
        topicsCreated: 0,
        likesReceived: 0,
        likesGiven: 0,
    },
    // Lv2：Discourse 默认
    2: {
        days: 15,
        topicsAbs: 20,
        topicsPct: 0,
        postsAbs: 100,
        postsPct: 0,
        replies: 3,
        topicsCreated: 0,
        likesReceived: 1,
        likesGiven: 1,
    },
    // Lv3：Discourse 默认（50 天 / 25% 话题 / 25% 帖子 / 回复 10 / 获赞 20 / 给赞 30）
    3: {
        days: 50,
        topicsAbs: 0,
        topicsPct: 0.25,
        postsAbs: 0,
        postsPct: 0.25,
        replies: 10,
        topicsCreated: 0,
        likesReceived: 20,
        likesGiven: 30,
    },
};

/** 站点总量（`/about.json`），用来把百分比条件换算成具体数字 */
export interface SiteTotals {
    topics: number;
    posts: number;
}

/** 把异常收敛成一句可展示的文案（不抛给宿主） */
export function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/** JSON 解析失败返回 null，由调用方按「没有结构化正文」处理 */
export function parseJson(text: string): unknown {
    if (text.length === 0) return null;
    try {
        return JSON.parse(text) as unknown;
    } catch {
        return null;
    }
}

/** 取对象字段，类型不符时返回 undefined，避免逐层 as 断言 */
export function field(source: unknown, key: string): unknown {
    if (source === null || typeof source !== 'object') return undefined;
    return (source as Record<string, unknown>)[key];
}

/** 数字字段，非有限数时取默认值 */
export function numberField(source: unknown, key: string, fallback: number): number {
    const value = field(source, key);
    return typeof value === 'number' && isFinite(value) ? value : fallback;
}

/** 文本字段，非字符串时取默认值 */
export function stringField(source: unknown, key: string, fallback: string): string {
    const value = field(source, key);
    return typeof value === 'string' && value.length > 0 ? value : fallback;
}

/** 把相对地址补成绝对地址；已经是绝对地址的原样返回 */
function absoluteUrl(path: string): string {
    if (path.length === 0 || path.indexOf('http') === 0) return path;
    return `${SITE_URL}${path.charAt(0) === '/' ? '' : '/'}${path}`;
}

/** 头像地址：模板里是 `{size}` 占位，卡片按 96 取（两倍屏下的 48px 缩略图） */
export function avatarUrl(template: string): string {
    return absoluteUrl(template.replace('{size}', '96'));
}

/**
 * 从列表响应里取话题摘要。
 *
 * 结构不符时返回空数组而不是抛错：过盾失败时服务端返回的往往是 HTML，
 * 这时「0 条话题」本身就是有效结论，由调用方展示引导文案。
 */
export function parseTopics(payload: unknown, limit: number): TopicSummary[] {
    const topics = field(field(payload, 'topic_list'), 'topics');
    if (!Array.isArray(topics)) return [];
    const users = field(payload, 'users');
    // users 表用来把 posters 里的 user_id 还原成用户名
    const names: Record<string, string> = {};
    if (Array.isArray(users)) {
        for (const user of users) {
            const id = numberField(user, 'id', -1);
            const username = field(user, 'username');
            if (id >= 0 && typeof username === 'string') names[String(id)] = username;
        }
    }
    const result: TopicSummary[] = [];
    for (const item of topics) {
        const id = numberField(item, 'id', 0);
        const title = stringField(item, 'title', '');
        if (id <= 0 || title.length === 0) continue;
        // 作者取首帖发表人；取不到时留空，不显示「未知用户」这种噪音
        let author = '';
        const posters = field(item, 'posters');
        if (Array.isArray(posters)) {
            for (const poster of posters) {
                if (stringField(poster, 'description', '').indexOf('Original Poster') < 0) continue;
                author = names[String(numberField(poster, 'user_id', -1))] ?? '';
            }
        }
        result.push({
            id,
            title,
            author,
            replies: numberField(item, 'posts_count', 1) - 1,
            createdAt: Date.parse(stringField(item, 'created_at', '')) || 0,
        });
        if (result.length >= limit) break;
    }
    return result;
}

/**
 * `/u/<name>.json` → 资料卡需要的那几个字段。
 *
 * 两点容易踩错，都在这里收口：
 * - 统计在 `user.stats` 里，不在 `user` 上，放错一层会得到「0 话题」；
 * - 徽章在 `user.badges` 里（顶层同名字段是不同含义），取不到按空数组。
 *
 * 匿名访问只返回公开字段；缺字段留空/取 0，由卡片决定哪些行不渲染。
 */
export function parseProfile(payload: unknown): UserProfile | null {
    const user = field(payload, 'user');
    const username = stringField(user, 'username', '');
    // 没有用户名说明这不是资料响应（过盾失败时返回的是 HTML）
    if (username.length === 0) return null;
    const stats = field(user, 'stats');
    const rawBadges = field(user, 'badges');
    const badges: string[] = [];
    if (Array.isArray(rawBadges)) {
        for (const badge of rawBadges) {
            const name = stringField(badge, 'name', '');
            if (name.length > 0) badges.push(name);
        }
    }
    return {
        username,
        name: stringField(user, 'name', ''),
        title: stringField(user, 'title', ''),
        avatar: avatarUrl(stringField(user, 'avatar_template', '')),
        topics: numberField(stats, 'topics_created', 0),
        posts: numberField(stats, 'post_count', 0),
        likes: numberField(stats, 'likes_received', 0),
        trust: numberField(user, 'trust_level', 0),
        badges,
        joinedAt: Date.parse(stringField(user, 'created_at', '')) || 0,
    };
}

/**
 * `/session/current.json` → 当前登录账号。
 *
 * 匿名访问时 `current_user` 是 null 或空对象，返回 null 表示「未登录」。
 */
export function parseCurrentUser(payload: unknown): CurrentUser | null {
    const user = field(payload, 'current_user');
    const username = stringField(user, 'username', '');
    if (username.length === 0) return null;
    return {
        id: numberField(user, 'id', 0),
        username,
        name: stringField(user, 'name', ''),
        avatar: avatarUrl(stringField(user, 'avatar_template', '')),
        unreadNotifications: numberField(user, 'unread_notifications', 0),
        // 兼容两种形状：站点原生 snake_case 与本地缓存里的 camelCase
        trustLevel: numberField(user, 'trust_level', numberField(user, 'trustLevel', -1)),
    };
}

/**
 * `/u/<me>/summary.json` → 阅读统计。
 *
 * 统计在顶层 `user_summary` 段里（Discourse 的字段名，与资料卡的 `user.stats`
 * 不是同一份）；兼容旧站点的 `summary`。整段缺失说明响应不是本人视角，返回 null。
 */
export function parseReadStats(payload: unknown): ReadStats | null {
    const summary = field(payload, 'user_summary') ?? field(payload, 'summary');
    if (summary === null || typeof summary !== 'object') return null;
    return {
        postsRead: numberField(summary, 'posts_read_count', 0),
        topicsEntered: numberField(summary, 'topics_entered', 0),
        timeReadSeconds: numberField(summary, 'time_read', 0),
        daysVisited: numberField(summary, 'days_visited', 0),
        postsReadCount: numberField(summary, 'posts_read_count', 0),
        postCount: numberField(summary, 'post_count', 0),
        topicCount: numberField(summary, 'topic_count', 0),
        likesReceived: numberField(summary, 'likes_received', 0),
        likesGiven: numberField(summary, 'likes_given', 0),
    };
}

/**
 * 从 `/u/<name>/summary.json` 里取信任等级。
 *
 * 关键：`trust_level` 挂在**顶层 `user`** 段，`/session/current.json` 的
 * `current_user` 不返回它。此前卡片用 `current_user.trust_level` 兜底成 0，
 * 所以任何人看自己都是 L0 —— 这是上一版的 bug。
 *
 * @returns 0~4；取不到返回 -1，卡片据此显示「未知」而不是伪造的 L0
 */
export function parseTrustLevel(payload: unknown): number {
    const level = numberField(field(payload, 'user'), 'trust_level', -1);
    return level >= 0 && level <= 4 ? level : -1;
}

/** `/about.json` → 站点话题/帖子总量，用于把百分比门槛换算成具体数字 */
export function parseSiteTotals(payload: unknown): SiteTotals | null {
    const about = field(payload, 'about');
    const stats = field(about, 'stats');
    const topics = numberField(stats, 'topic_count', -1);
    const posts = numberField(stats, 'post_count', -1);
    if (topics < 0 || posts < 0) return null;
    return { topics, posts };
}

/** `/read.json` → 我读过的话题；结构不符时返回空数组 */
export function parseReadTopics(payload: unknown, limit: number): ReadTopic[] {
    const topics = field(payload, 'topics');
    if (!Array.isArray(topics)) return [];
    const result: ReadTopic[] = [];
    for (const item of topics) {
        const id = numberField(item, 'topic_id', numberField(item, 'id', 0));
        const title = stringField(item, 'title', '');
        if (id <= 0 || title.length === 0) continue;
        result.push({
            id,
            title,
            lastReadAt: Date.parse(stringField(item, 'last_read_at', stringField(item, 'bumped_at', ''))) || 0,
            replies: numberField(item, 'posts_count', 1) - 1,
        });
        if (result.length >= limit) break;
    }
    return result;
}

/**
 * 把一条统计换算成「已达成 / 门槛」的条件行。
 *
 * 百分比门槛依赖站点总量；没有总量时 `required` 给 null，卡片只显示已达成值，
 * 不编造一个假分数线。
 */
function requirementOf(
    label: string,
    current: number,
    required: number | null,
    unit: string,
): TrustRequirement {
    return { label, current: Math.max(0, Math.round(current)), required, unit };
}

/**
 * 根据当前等级 + 本站统计 + 站点总量，算升到下一级的各项进度。
 *
 * ## 为什么不能只看站点 hint
 *
 * linux.do 的 `trust_level_hint` 只给一句文字（「访问 15 天、浏览 20 个话题…」），
 * 没有任何已完成量，用户看不到「我现在 10/50」。必须拿 `/u/<me>/summary.json`
 * 里的 `days_visited`/`topics_entered`/`posts_read_count`/`time_read` 逐项比对。
 *
 * @param level 当前信任等级；-1 表示未知，返回空进度
 * @param stats 本站统计
 * @param totals 站点总量；null 表示百分比条件无法换算
 */
export function trustRequirementsOf(
    level: number,
    stats: ReadStats | null,
    totals: SiteTotals | null,
): TrustRequirement[] {
    if (level < 0 || level >= 3 || stats === null) return [];
    const rule = TRUST_RULES[level + 1];
    if (rule === undefined) return [];
    const result: TrustRequirement[] = [];
    result.push(requirementOf('访问天数', stats.daysVisited, rule.days, '天'));
    if (rule.topicsAbs > 0) {
        result.push(requirementOf('浏览话题', stats.topicsEntered, rule.topicsAbs, '个'));
    } else if (rule.topicsPct > 0) {
        const required = totals === null ? null : Math.ceil(totals.topics * rule.topicsPct);
        result.push(requirementOf('浏览话题', stats.topicsEntered, required, '个'));
    }
    if (rule.postsAbs > 0) {
        result.push(requirementOf('阅读帖子', stats.postsRead, rule.postsAbs, '篇'));
    } else if (rule.postsPct > 0) {
        const required = totals === null ? null : Math.ceil(totals.posts * rule.postsPct);
        result.push(requirementOf('阅读帖子', stats.postsRead, required, '篇'));
    }
    if (rule.replies > 0) {
        result.push(requirementOf('回复', stats.postCount, rule.replies, '次'));
    }
    if (rule.topicsCreated > 0) {
        result.push(requirementOf('发布话题', stats.topicCount, rule.topicsCreated, '个'));
    }
    if (rule.likesReceived > 0) {
        result.push(requirementOf('获赞', stats.likesReceived, rule.likesReceived, '个'));
    }
    if (rule.likesGiven > 0) {
        result.push(requirementOf('给赞', stats.likesGiven, rule.likesGiven, '个'));
    }
    if (level === 0) {
        // Lv1 还要求阅读 30 分钟：time_read 是秒，换算成分钟展示
        result.push(requirementOf('阅读时长', Math.floor(stats.timeReadSeconds / 60), 30, '分钟'));
    }
    return result;
}

/**
 * 单条条件的完成度（0~1）。缺门槛时按「已达成」算 1，
 * 避免整条进度条因为某一项无法换算而被拉低。
 */
export function requirementFraction(item: TrustRequirement): number {
    if (item.required === null || item.required <= 0) return 1;
    return Math.min(1, item.current / item.required);
}
