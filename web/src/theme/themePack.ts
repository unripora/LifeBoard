/**
 * 主题文件格式与校验。
 *
 * 主题是一份可直接编辑的 `.css` 文件：顶部 `/*! ... *\/` 注释块记录名称、
 * 作者、版本和简介，其余部分就是自定义 CSS，便于手改、备份与版本对比。
 * 旧版 JSON 主题包仍可导入；导入前会拒绝 `@import` 与
 * 非 `data:` / `#` 的 `url()`，避免别人的主题让本机向第三方发请求。
 */
export const THEME_PACK_API_VERSION = 1

/** 自定义样式长度上限：本机自用足够，同时避免异常输入撑爆设置存储 */
export const CUSTOM_CSS_MAX = 500_000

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

type HeaderMeta = Partial<Pick<ThemePackMeta, 'name' | 'author' | 'version' | 'description'>>

/** 主题文件顶部注释块里识别的字段，中英文键名都接受 */
const HEADER_KEYS: Record<string, 'name' | 'author' | 'version' | 'description'> = {
  name: 'name',
  名称: 'name',
  author: 'author',
  作者: 'author',
  version: 'version',
  版本: 'version',
  description: 'description',
  简介: 'description',
}

const HEADER_MARKER = /lifeboard\s*(?:主题|theme)/i

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

function asText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  return text ? text.slice(0, max) : undefined
}

/**
 * 把文件拆成顶部元信息注释块与 CSS 正文。
 *
 * 普通 CSS 也可能以 `/*!` 开头（许可证注释），所以只有识别到
 * `LifeBoard 主题` 标题或至少一个已知字段时才当作元信息块，否则整段按 CSS 处理。
 */
function splitCssTheme(text: string): { css: string; meta: HeaderMeta } {
  if (!text.startsWith('/*!')) return { css: text.trim(), meta: {} }
  const end = text.indexOf('*/')
  if (end < 0) return { css: text.trim(), meta: {} }

  const lines = text
    .slice(3, end)
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*\*?\s*/, '').trim())

  const meta: HeaderMeta = {}
  let recognized = false
  let marker = false
  for (const line of lines) {
    if (!line) continue
    if (HEADER_MARKER.test(line)) {
      marker = true
      continue
    }
    const match = /^([^:：]+)[:：]\s*(.*)$/.exec(line)
    if (!match) continue
    const key = HEADER_KEYS[match[1].trim().toLowerCase()]
    if (!key) continue
    recognized = true
    const value = match[2].trim()
    if (!value) continue
    if (key === 'version') {
      const version = Number.parseInt(value, 10)
      if (Number.isFinite(version) && version >= 1) meta.version = version
    } else if (key === 'name') {
      meta.name = value
    } else if (key === 'author') {
      meta.author = value
    } else {
      meta.description = value
    }
  }

  if (!marker && !recognized) return { css: text.trim(), meta: {} }
  return { css: text.slice(end + 2).trim(), meta }
}

function validateCss(
  css: string,
  meta: HeaderMeta,
  fallbackName?: string,
): ThemePackParseResult {
  if (!css.trim()) return { ok: false, error: '主题文件里没有 CSS 内容' }
  if (css.length > CUSTOM_CSS_MAX) {
    return { ok: false, error: `CSS 超出长度上限（${CUSTOM_CSS_MAX} 字符）` }
  }
  if (/@import\b/i.test(css)) {
    return { ok: false, error: '主题文件不允许使用 @import' }
  }

  const remote = [...css.matchAll(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi)]
    .map((match) => match[2].trim())
    .filter((url) => url && !/^(data:|#)/i.test(url))
  if (remote.length > 0) {
    return { ok: false, error: '主题文件不允许引用外部资源（url 只能是 data: 或 #）' }
  }

  const name = asText(meta.name, NAME_MAX) ?? asText(fallbackName, NAME_MAX) ?? '未命名主题'
  const versionValue = typeof meta.version === 'number' ? Math.round(meta.version) : 1

  return {
    ok: true,
    pack: {
      name,
      author: asText(meta.author, AUTHOR_MAX),
      version: versionValue >= 1 ? versionValue : 1,
      description: asText(meta.description, DESCRIPTION_MAX),
      apiVersion: THEME_PACK_API_VERSION,
      css,
    },
  }
}

/** 解析旧版 JSON 主题包；新导出已改为 CSS，这里只为兼容旧备份 */
function parseLegacyJsonPack(text: string): ThemePackParseResult {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { ok: false, error: '不是合法的 JSON，请检查文件是否完整' }
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, error: '主题包格式不正确，应为 JSON 对象' }
  }

  const record = parsed as Record<string, unknown>
  const apiVersion = typeof record.apiVersion === 'number' ? record.apiVersion : 1
  if (apiVersion !== THEME_PACK_API_VERSION) {
    return { ok: false, error: `主题包版本不兼容：需要 apiVersion ${THEME_PACK_API_VERSION}` }
  }

  const versionValue = typeof record.version === 'number' ? Math.round(record.version) : 1
  return validateCss(typeof record.css === 'string' ? record.css : '', {
    name: typeof record.name === 'string' ? record.name : undefined,
    author: typeof record.author === 'string' ? record.author : undefined,
    version: versionValue >= 1 ? versionValue : 1,
    description: typeof record.description === 'string' ? record.description : undefined,
  })
}

/**
 * 解析主题文件文本；所有失败都返回可直接展示的中文原因。
 *
 * `.css` 没有元信息注释块时，可用 `fallbackName`（通常取文件名）作为主题名。
 */
export function parseThemePack(raw: string, fallbackName?: string): ThemePackParseResult {
  const text = stripBom(raw).trim()
  if (!text) return { ok: false, error: '主题文件内容为空' }

  if (text.startsWith('{')) return parseLegacyJsonPack(text)

  const { css, meta } = splitCssTheme(text)
  return validateCss(css, meta, fallbackName)
}

/** 元信息值写入单行注释：去掉换行，避免提前闭合注释 */
function inlineHeaderValue(value: string): string {
  return value.replace(/\r?\n/g, ' ').replace(/\*\//g, '* /').trim()
}

/** 序列化成可直接编辑的 .css 主题文件：元信息放在顶部注释块里 */
export function serializeThemePack(pack: ThemePack): string {
  const lines = ['/*!', ' * LifeBoard 主题']
  lines.push(` * 名称: ${inlineHeaderValue(pack.name || '未命名主题')}`)
  const author = pack.author ? inlineHeaderValue(pack.author) : ''
  if (author) lines.push(` * 作者: ${author}`)
  lines.push(` * 版本: ${pack.version ?? 1}`)
  const description = pack.description ? inlineHeaderValue(pack.description) : ''
  if (description) lines.push(` * 简介: ${description}`)
  lines.push(' */')
  return `${lines.join('\n')}\n${pack.css.trim()}\n`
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
