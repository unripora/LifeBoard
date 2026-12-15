import type { HttpResponse } from '../types/ctx.js';
import type { UiNode } from '../types/plugin-contract.js';

const KEY = 'network.doh';
export const TOGGLE = 'doh-toggle';

export function enabled(): boolean {
    const value = ctx.storage.get(KEY);
    // `cloudflare` 是旧版保存值，读取时按 ECH 直连处理。
    return value === 'ech' || value === 'cloudflare';
}

export function toggle(): string | null {
    const next = !enabled();
    if (next && ctx.http.supportsEch !== true) return '请升级 LifeBoard 后再开启 ECH 直连';
    try {
        ctx.storage.set(KEY, next ? 'ech' : 'off');
        if (enabled() === next) return null;
    } catch { /* 写入失败时不切换显示状态 */ }
    return '网络设置保存失败，请重试';
}

export function networkPanel(): UiNode {
    const active = enabled();
    const available = ctx.http.supportsEch === true;
    const hint = available
        ? '卡片 HTTP 直连时走 DoH + ECH，代理优先；下次刷新生效。沉浸页按设置里的网络方案走，Cloudflare 验证需手动完成。'
        : active ? '宿主不支持 ECH，卡片 HTTP 请求已暂停。请升级宿主或关闭 ECH。' : '升级 LifeBoard 后可为卡片开启 ECH 直连。';
    return { type: 'column', card: false, children: [
        { type: 'text', body: hint, emphasis: 'caption', card: false },
        ...(available || active ? [{ type: 'button' as const, label: active ? '关闭 ECH 直连' : '开启 ECH 直连', actionId: TOGGLE }] : []),
    ] };
}

/** 只供卡片 HTTP 使用，浏览器的同源取数不经过这里。 */
export async function cardGet(url: string): Promise<HttpResponse> {
    if (!enabled()) return ctx.http.get(url);
    if (ctx.http.supportsEch !== true) throw new Error('当前宿主不支持 ECH');
    const response = await ctx.http.get(url, { doh: 'ech', followRedirects: false, timeoutMs: 12000, retry: false });
    if (response.dnsMode !== 'proxy' && response.dnsMode !== 'ech') {
        throw new Error('宿主未确认解析方式');
    }
    return response;
}
