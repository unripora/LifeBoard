/**
 * 主题包格式与校验。
 *
 * 主题包只是一段 CSS 加元信息，用于在用户之间复制分享；不含脚本。
 * `apiVersion` 用来拦住未来不兼容的包。导入前会拒绝 `@import` 与
 * 非 `data:` / `#` 的 `url()`，避免别人的主题让本机向第三方发请求。
 */
export const THEME_PACK_API_VERSION = 1

/** 自定义样式长度上限：本机自用足够，同时避免异常输入撑爆设置存储 */
export const CUSTOM_CSS_MAX = 200_000

export interface ThemePackMeta {
  name: string
  author?: string
  version?: number
  description?: string
  apiVersion: number
}

export interface ThemePack extends ThemePackMeta {
  css: string
}

export type ThemePackParseResult =
  | { ok: true; pack: ThemePack }
  | { ok: false; error: string }

const NAME_MAX = 60
const AUTHOR_MAX = 60
const DESCRIPTION_MAX = 200

function asText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  return text ? text.slice(0, max) : undefined
}

/** 解析用户粘贴的主题包文本；所有失败都返回可直接展示的中文原因 */
export function parseThemePack(raw: string): ThemePackParseResult {
  const text = raw.trim()
  if (!text) return { ok: false, error: '请先粘贴主题包内容' }

  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { ok: false, error: '不是合法的 JSON，请检查是否复制完整' }
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, error: '主题包格式不正确，应为 JSON 对象' }
  }

  const record = parsed as Record<string, unknown>
  const apiVersion = typeof record.apiVersion === 'number' ? record.apiVersion : 1
  if (apiVersion !== THEME_PACK_API_VERSION) {
    return { ok: false, error: `主题包版本不兼容：需要 apiVersion ${THEME_PACK_API_VERSION}` }
  }

  const css = typeof record.css === 'string' ? record.css : ''
  if (!css.trim()) return { ok: false, error: '主题包里没有 CSS 内容' }
  if (css.length > CUSTOM_CSS_MAX) {
    return { ok: false, error: `CSS 超出长度上限（${CUSTOM_CSS_MAX} 字符）` }
  }
  if (/@import\b/i.test(css)) {
    return { ok: false, error: '主题包不允许使用 @import' }
  }

  const remote = [...css.matchAll(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi)]
    .map((match) => match[2].trim())
    .filter((url) => url && !/^(data:|#)/i.test(url))
  if (remote.length > 0) {
    return { ok: false, error: '主题包不允许引用外部资源（url 只能是 data: 或 #）' }
  }

  const name = asText(record.name, NAME_MAX) ?? '未命名主题'
  const versionValue = typeof record.version === 'number' ? Math.round(record.version) : 1

  return {
    ok: true,
    pack: {
      name,
      author: asText(record.author, AUTHOR_MAX),
      version: versionValue >= 1 ? versionValue : 1,
      description: asText(record.description, DESCRIPTION_MAX),
      apiVersion,
      css,
    },
  }
}

/** 序列化成便于阅读和复制的 JSON */
export function serializeThemePack(pack: ThemePack): string {
  return JSON.stringify(
    {
      name: pack.name,
      author: pack.author,
      version: pack.version ?? 1,
      description: pack.description,
      apiVersion: THEME_PACK_API_VERSION,
      css: pack.css,
    },
    null,
    2,
  )
}

export function packMeta(pack: ThemePack): ThemePackMeta {
  return {
    name: pack.name,
    author: pack.author,
    version: pack.version ?? 1,
    description: pack.description,
    apiVersion: pack.apiVersion,
  }
}

/** 从设置里读出元信息；损坏时按「没有主题包」处理，不影响启动 */
export function readPackMeta(raw: string | null): ThemePackMeta | null {
  if (!raw) return null
  try {
    return parseMetaObject(JSON.parse(raw))
  } catch {
    return null
  }
}

function parseMetaObject(value: unknown): ThemePackMeta | null {
  if (typeof value !== 'object' || value === null) return null
  const record = value as Record<string, unknown>
  if (typeof record.name !== 'string' || !record.name.trim()) return null
  return {
    name: record.name.trim().slice(0, NAME_MAX),
    author: asText(record.author, AUTHOR_MAX),
    version: typeof record.version === 'number' ? record.version : 1,
    description: asText(record.description, DESCRIPTION_MAX),
    apiVersion: typeof record.apiVersion === 'number' ? record.apiVersion : 1,
  }
}

/** 导入前的快照，用于撤销一次导入 */
export interface ThemeBackup {
  css: string
  pack: ThemePackMeta | null
}

/** 从设置里读出撤销快照；损坏时当作没有，不影响启动 */
export function readThemeBackup(raw: string | null): ThemeBackup | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (typeof parsed.css !== 'string') return null
    return { css: parsed.css, pack: parseMetaObject(parsed.pack) }
  } catch {
    return null
  }
}
