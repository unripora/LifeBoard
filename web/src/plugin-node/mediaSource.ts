/**
 * `audio` / `video` 节点的地址判定（纯函数，便于单测）。
 *
 * 节点内容由插件提供，宿主直接在 DOM 上渲染媒体元素会绕过 `ctx.http` 的白名单，
 * 所以这里把「能不能播」拆成两步：
 * 1. `data:` 内联媒体或 `https:` 直链才进入候选；
 * 2. `https:` 还要命中该插件生效中的白名单（`*.` 通配规则与后端一致）。
 */

/** 内联媒体按 kind 限定 mime 前缀，避免把 `data:text/html` 塞进 src */
export function isInlineMedia(source: string, kind: 'audio' | 'video'): boolean {
  const value = source.trim()
  return value.startsWith(`data:${kind}/`)
}

/** 取出 https 地址的主机名；非 https / 非法 URL 返回 null */
export function httpsHost(source: string): string | null {
  const value = source.trim()
  if (!value.startsWith('https://')) return null
  try {
    return new URL(value).hostname.toLowerCase()
  } catch {
    return null
  }
}

/**
 * 域名白名单匹配，规则与 `SharedPluginWebBackend.isHostAllowed` 一致：
 * `example.com` 精确匹配，`*.example.com` 匹配子域（不含裸域）。
 */
export function hostAllowed(host: string, allowlist: string[]): boolean {
  const target = host.toLowerCase()
  return allowlist.some((entry) => {
    const rule = entry.trim().toLowerCase()
    if (!rule) return false
    if (rule.startsWith('*.')) {
      const suffix = rule.slice(1)
      return target.endsWith(suffix) && target.length > suffix.length
    }
    return target === rule
  })
}

/** 视频海报只接受内联图片 */
export function safePoster(uri: string | undefined | null): string | null {
  const value = (uri ?? '').trim()
  return /^data:image\/(png|jpe?g|gif|webp|svg\+xml);/i.test(value) ? value : null
}
