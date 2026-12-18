/**
 * connect.linux.do 信任等级周期统计。
 *
 * `/u/<name>/summary.json` 的 `days_visited` 是历史累计访问天数；linux.do 的信任等级
 * 进度页展示的是 `connect.linux.do` 上按周期（通常近 100 天）统计的访问天数等指标。
 * 两者口径不同，所以升级进度要用这里的周期数据，资料统计仍保留 summary 的累计值。
 *
 * HTML 解析与地址定义见 [connect-parse.ts]：网页侧同步也会复用它。
 * connect 由 Cloudflare 守护，拿不到时返回 null，调用方回退到 summary 估算。
 */

/// <reference path="../types/index.d.ts" />

import type { HttpResponse } from '../types/ctx.js';
import type { ReadStats } from './forum.js';
import { messageOf } from './forum.js';
import { enabled as echEnabled } from './network.js';
import type { ConnectStats } from './connect-parse.js';
import { CONNECT_URL, parseConnectHtml } from './connect-parse.js';

export type { ConnectStats };
export { CONNECT_URL, parseConnectHtml } from './connect-parse.js';

/**
 * 用周期统计覆盖 summary 的对应字段；connect 没给出的字段保留 summary 值。
 * 这样升级进度与站点信任等级页一致，同时保留回复数、发帖数等周期页没有的字段。
 */
export function mergeTrustStats(
    stats: ReadStats | null,
    connect: ConnectStats | null | undefined,
): ReadStats | null {
    if (!connect) return stats;
    const base: ReadStats = stats ?? {
        postsRead: 0,
        topicsEntered: 0,
        timeReadSeconds: 0,
        daysVisited: 0,
        postsReadCount: 0,
        postCount: 0,
        topicCount: 0,
        likesReceived: 0,
        likesGiven: 0,
    };
    const daysVisited = connect.daysVisited ?? base.daysVisited;
    const topicsEntered = connect.topicsViewed ?? base.topicsEntered;
    const postsRead = connect.postsRead ?? base.postsRead;
    return {
        ...base,
        daysVisited,
        topicsEntered,
        postsRead,
        postsReadCount: postsRead,
        likesGiven: connect.likesGiven ?? base.likesGiven,
        likesReceived: connect.likesReceived ?? base.likesReceived,
    };
}

async function requestConnect(): Promise<HttpResponse> {
    const options = { timeoutMs: 8000, retry: false };
    if (!echEnabled()) return ctx.http.get(CONNECT_URL, options);
    if (ctx.http.supportsEch !== true) throw new Error('当前宿主不支持 ECH');
    const response = await ctx.http.get(CONNECT_URL, { ...options, doh: 'ech' });
    if (response.dnsMode !== 'proxy' && response.dnsMode !== 'ech') {
        throw new Error('宿主未确认解析方式');
    }
    return response;
}

/**
 * 拉取并解析 connect.linux.do 信任等级周期统计。
 *
 * 主路径由网页侧同步顺手把周期统计写进缓存（见 `web-src/sync.js`），
 * 这里补充从插件侧直接取一次：宿主共享的 clearance 会话会用上网页侧过盾后
 * 存下来的 Cookie，因此首次成功后后续直连也能拿到。
 * 任意失败返回 null，由资料卡退回 summary 估算。
 */
export async function loadConnectStats(): Promise<ConnectStats | null> {
    try {
        // 对端是子域：能同步到 .linux.do 域 Cookie（cf_clearance 等）就同步，失败不阻断
        try {
            await ctx.auth.ensureSession({ origin: CONNECT_URL });
        } catch {
            // 宿主未允许这个 origin 或平台不支持时忽略，主站 Cookie 仍可走 SSO
        }
        const response = await requestConnect();
        const body = typeof response.body === 'string' ? response.body : '';
        const stats = parseConnectHtml(body);
        if (!response.ok || stats === null) {
            ctx.log.w('LinuxDo', `读取信任等级周期统计失败：HTTP ${response.status}`);
            return null;
        }
        return stats;
    } catch (error) {
        ctx.log.w('LinuxDo', `读取信任等级周期统计失败：${messageOf(error)}`);
        return null;
    }
}
