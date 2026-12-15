import type { HttpResponse } from '../types/ctx.js';
import type { UiNode } from '../types/plugin-contract.js';

const KEY = 'network.doh';
export const TOGGLE = 'doh-toggle';

export function enabled(): boolean {
    return ctx.storage.get(KEY) === 'cloudflare';
}

export function toggle(): string | null {
    const next = !enabled();
    if (next && ctx.http.supportsDoh !== true) return '请升级 LifeBoard 后再开启加密解析';
    try {
        ctx.storage.set(KEY, next ? 'cloudflare' : 'off');
        if (enabled() === next) return null;
    } catch { /* 写入失败时不切换显示状态 */ }
    return '网络设置保存失败，请重试';
}

export function networkPanel(): UiNode {
    const active = enabled();
    const available = ctx.http.supportsDoh === true;
    const hint = available
        ? '仅卡片 HTTP 直连时向 Cloudflare 查询域名，代理优先。下次刷新生效，沉浸页和登录保持原设置。'
        : active ? '宿主不支持 DoH，卡片 HTTP 请求已暂停。请升级宿主或关闭 DoH。' : '升级 LifeBoard 后可为卡片开启加密解析。';
    return { type: 'column', card: false, children: [
        { type: 'text', body: hint, emphasis: 'caption', card: false },
        ...(available || active ? [{ type: 'button' as const, label: active ? '关闭 Cloudflare DoH' : '开启 Cloudflare DoH', actionId: TOGGLE }] : []),
    ] };
}

/** 只供卡片 HTTP 使用，浏览器的同源取数不经过这里。 */
export async function cardGet(url: string): Promise<HttpResponse> {
    if (!enabled()) return ctx.http.get(url);
    if (ctx.http.supportsDoh !== true) throw new Error('当前宿主不支持 DoH');
    const response = await ctx.http.get(url, { doh: 'cloudflare', followRedirects: false, timeoutMs: 12000, retry: false });
    if (response.dnsMode !== 'proxy' && response.dnsMode !== 'cloudflare') throw new Error('宿主未确认解析方式');
    return response;
}
