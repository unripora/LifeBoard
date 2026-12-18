/**
 * connect.linux.do 信任等级周期统计：地址与 HTML 解析。
 *
 * 独立成无运行时依赖的模块：插件侧（QuickJS）与网页侧（`web-src/sync.js`）
 * 共用同一份解析逻辑，避免两个运行时各写一套口径。
 */

export const CONNECT_URL = 'https://connect.linux.do/';

export interface ConnectStats {
    /** 周期内访问天数；字段缺失为 null */
    daysVisited: number | null;
    topicsViewed: number | null;
    topicsRepliedTo: number | null;
    postsRead: number | null;
    likesGiven: number | null;
    likesReceived: number | null;
    /** 统计周期（天），默认 100 */
    timePeriod: number;
}

interface Metric {
    label: string;
    value: number;
}

function decodeEntities(text: string): string {
    return text
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&#39;/gi, "'")
        .replace(/&quot;/gi, '"');
}

function classNames(tag: string): string[] {
    const match = tag.match(/\bclass\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    const value = match?.[1] ?? match?.[2] ?? '';
    return value.toLowerCase().split(/\s+/).filter(Boolean);
}

function styleOf(tag: string): string {
    const match = tag.match(/\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    return decodeEntities(match?.[1] ?? match?.[2] ?? '');
}

function cssVar(style: string, name: string): number | null {
    const match = style.match(new RegExp(`${name.replace('-', '\\-')}\\s*:\\s*([0-9.]+)`));
    if (match === null) return null;
    const value = Number.parseFloat(match[1] ?? '');
    return Number.isFinite(value) ? value : null;
}

/**
 * 从 connect.linux.do 的 HTML 里提取卡片指标。
 *
 * 用标签流而不是嵌套正则：``.tl3-ring`` / ``.tl3-bar-item`` 内部都有多层 div，
 * 正则无法可靠配平嵌套层级；按打开标签逐个识别 class 与紧随的文本即可。
 */
export function parseConnectHtml(html: string): ConnectStats | null {
    if (!html || html.indexOf('tl3-') < 0) return null;

    const metrics: Metric[] = [];
    let mode: 'ring' | 'bar' | null = null;
    let label = '';
    let collect: 'label' | 'nums' | null = null;
    let buffer = '';
    let ringValue: number | null = null;
    let barNums: number | null = null;
    let barFill: number | null = null;

    const flush = () => {
        if (mode === null) return;
        const value = mode === 'ring'
            ? ringValue
            : (barNums !== null && barNums > 0 ? barNums : barFill);
        if (label.length > 0 && value !== null) metrics.push({ label, value });
        label = '';
        collect = null;
        buffer = '';
        ringValue = null;
        barNums = null;
        barFill = null;
    };

    const tokens = html.match(/<[^>]*>|[^<]+/g) ?? [];
    for (const token of tokens) {
        if (!token.startsWith('<')) {
            if (collect !== null) buffer += token;
            continue;
        }
        if (collect !== null) {
            const text = decodeEntities(buffer).replace(/\s+/g, ' ').trim();
            if (collect === 'label') {
                label = text;
            } else if (text.length > 0) {
                const number = text.replace(/[,，\s]/g, '').match(/-?\d+/);
                const parsed = number ? Number.parseInt(number[0], 10) : Number.NaN;
                if (Number.isFinite(parsed)) barNums = parsed;
            }
            collect = null;
            buffer = '';
        }
        if (token.startsWith('</')) continue;
        const classes = classNames(token);
        if (classes.includes('tl3-ring')) {
            flush();
            mode = 'ring';
            continue;
        }
        if (classes.includes('tl3-bar-item')) {
            flush();
            mode = 'bar';
            continue;
        }
        if (mode === 'ring') {
            if (classes.includes('tl3-ring-label')) {
                collect = 'label';
            } else if (classes.includes('tl3-ring-circle')) {
                const value = cssVar(styleOf(token), '--val');
                if (value !== null) ringValue = value;
            }
        } else if (mode === 'bar') {
            if (classes.includes('tl3-bar-label')) {
                collect = 'label';
            } else if (classes.includes('tl3-bar-nums')) {
                collect = 'nums';
            } else if (classes.includes('tl3-bar-fill')) {
                const value = cssVar(styleOf(token), '--val');
                if (value !== null) barFill = value;
            }
        }
    }
    flush();
    if (metrics.length === 0) return null;

    return {
        daysVisited: matchMetric(metrics, ['访问天数', 'days visited', 'days_visited']),
        topicsViewed: matchMetric(metrics, ['浏览话题', '浏览主题', 'topics viewed']),
        topicsRepliedTo: matchMetric(metrics, ['回复话题', '回复主题', 'topics replied']),
        postsRead: matchMetric(metrics, ['已读帖子', '浏览帖子', 'posts read']),
        likesGiven: matchMetric(metrics, ['点赞', '送赞', 'likes given'], ['获', 'received']),
        likesReceived: matchMetric(
            metrics,
            ['获赞', 'likes received'],
            ['天数', '用户', '人数', 'days', 'users'],
        ),
        timePeriod: parseTimePeriod(html),
    };
}

function matchMetric(metrics: Metric[], keywords: string[], excludes: string[] = []): number | null {
    for (const metric of metrics) {
        const label = metric.label.toLowerCase();
        if (excludes.some((word) => label.includes(word.toLowerCase()))) continue;
        if (keywords.some((word) => label.includes(word.toLowerCase()))) return metric.value;
    }
    return null;
}

function parseTimePeriod(html: string): number {
    const match = html.match(
        /<[^>]*class\s*=\s*(?:"[^"]*card-subtitle[^"]*"|'[^']*card-subtitle[^']*')[^>]*>([^<]*)</i,
    );
    const text = match ? decodeEntities(match[1] ?? '').trim() : '';
    const period = text.match(/(\d+)\s*(?:天|days?)/i);
    if (period !== null) {
        const value = Number.parseInt(period[1] ?? '', 10);
        if (Number.isFinite(value) && value > 0) return value;
    }
    return 100;
}
