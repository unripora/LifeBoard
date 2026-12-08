/**
 * QCBookLog 多地址配置与测速缓存（M2）。
 *
 * 职责边界：
 * - 凭据（`baseUrls` / `passcode` / 旧 `baseUrl`）的读取、迁移与保存
 * - 地址规范化、私网校验、去重与数量限制
 * - `selection.json` 的模式、固定项与测速缓存读写（按配置代数失效）
 *
 * 这里不发起网络请求；探测与选优在 selection.js，鉴权会话在 api.js。
 */

export const SLOT_BASES = 'baseUrls'
export const SLOT_LEGACY = 'baseUrl'
export const SLOT_PASS = 'passcode'

export const SELECTION_FILE = 'selection.json'
export const DEFAULT_BASE = 'http://127.0.0.1:3000'
export const MAX_BASES = 5

export const CACHE_MS = 180000
export const TOLERANCE_MS = 50
export const COOLDOWN_MS = 300000
export const FAILURE_LIMIT = 3

const MAX_BASE_LENGTH = 512

function isPrivateHost(host) {
  if (!host) return false
  if (host === 'localhost' || host === '::1') return true
  const parts = host.split('.')
  if (parts.length !== 4) return false
  const octets = parts.map(function (part) {
    if (!/^\d{1,3}$/.test(part)) return -1
    return Number(part)
  })
  if (octets.some(function (value) { return value < 0 || value > 255 })) return false
  const a = octets[0]
  const b = octets[1]
  if (a === 127) return true
  if (a === 10) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  return false
}

/** 规范化并校验一个地址；非法时返回 { ok:false, error } */
export function validateBase(raw) {
  let value = String(raw === undefined || raw === null ? '' : raw).trim()
  if (!value) return { ok: false, error: '地址为空' }
  if (!/^https?:\/\//i.test(value)) value = 'http://' + value
  if (value.length > MAX_BASE_LENGTH) return { ok: false, error: '地址过长（最多 ' + MAX_BASE_LENGTH + ' 字符）' }
  if (/^https?:\/\/[^/?#]*@/i.test(value)) {
    return { ok: false, error: '地址不能包含用户名或密码' }
  }
  const matched = /^(https?):\/\/([^/?#]+)(\/[^?#]*)?$/i.exec(value)
  if (!matched) return { ok: false, error: '只支持 http/https 的完整地址' }
  const scheme = matched[1].toLowerCase()
  const authority = matched[2]
  const path = (matched[3] || '').replace(/\/+$/, '')

  let host = ''
  let port = ''
  if (authority.charAt(0) === '[') {
    const end = authority.indexOf(']')
    if (end < 0) return { ok: false, error: 'IPv6 地址缺少右方括号' }
    host = authority.slice(1, end)
    const rest = authority.slice(end + 1)
    if (rest && rest.charAt(0) !== ':') return { ok: false, error: '地址端口格式不正确' }
    port = rest ? rest.slice(1) : ''
  } else {
    const colon = authority.lastIndexOf(':')
    if (colon >= 0) {
      host = authority.slice(0, colon)
      port = authority.slice(colon + 1)
    } else {
      host = authority
    }
  }
  if (!host) return { ok: false, error: '缺少主机名' }
  host = host.toLowerCase()
  if (port && !/^\d{1,5}$/.test(port)) return { ok: false, error: '端口必须是数字' }
  if (port) {
    const number = Number(port)
    if (number <= 0 || number > 65535) return { ok: false, error: '端口超出范围' }
    if ((scheme === 'http' && number === 80) || (scheme === 'https' && number === 443)) port = ''
  }
  if (!isPrivateHost(host)) {
    return {
      ok: false,
      error: '主机仅允许 localhost、回环或内网 IPv4（10/8、172.16/12、192.168/16）与 ::1',
    }
  }
  const hostText = host.indexOf(':') >= 0 ? '[' + host + ']' : host
  return { ok: true, value: scheme + '://' + hostText + (port ? ':' + port : '') + path }
}

/** 单行输入 → 地址列表；分号分隔，允许空项，去重并逐项报错 */
export function parseBaseInput(text) {
  const raw = String(text === undefined || text === null ? '' : text)
  const items = raw.split(';')
  const urls = []
  const errors = []
  items.forEach(function (item) {
    const trimmed = item.trim()
    if (!trimmed) return
    const result = validateBase(trimmed)
    if (!result.ok) {
      errors.push(trimmed + '：' + result.error)
      return
    }
    if (urls.indexOf(result.value) < 0) urls.push(result.value)
  })
  if (raw.trim() && urls.length === 0 && errors.length === 0) {
    errors.push('没有可用的地址')
  }
  if (urls.length > MAX_BASES) {
    errors.push('最多只能保存 ' + MAX_BASES + ' 个地址（当前 ' + urls.length + ' 个）')
  }
  return { urls: urls, errors: errors }
}

/** 用户明确保存空列表时恢复插件默认地址 */
export function withDefaultWhenEmpty(text) {
  const parsed = parseBaseInput(text)
  if (!parsed.urls.length && !String(text || '').trim()) {
    return { urls: [DEFAULT_BASE], errors: [] }
  }
  return parsed
}

function hashString(text) {
  let hash = 2166136261
  const value = String(text || '')
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = (hash * 16777619) >>> 0
  }
  return ('00000000' + hash.toString(16)).slice(-8)
}

/** 配置代数：地址列表或口令变化后，旧测速结果必须作废 */
export function revisionOf(bases, pass) {
  return hashString((bases || []).join(';') + '#' + hashString(pass || '') + '#' + (bases || []).length)
}

export function readSelectionRaw() {
  try {
    const text = ctx.files.read(SELECTION_FILE)
    if (!text) return null
    const parsed = JSON.parse(text)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed
  } catch (error) {
    return null
  }
}

function writeSelectionRaw(value) {
  try {
    ctx.files.write(SELECTION_FILE, JSON.stringify(value || {}))
  } catch (error) {
    ctx.log.w('qcbooklog: 写入 ' + SELECTION_FILE + ' 失败 ' + describe(error))
  }
}

/** 当前模式与固定项；与测速缓存无关，配置修改后仍保留 */
export function readMode() {
  const raw = readSelectionRaw() || {}
  return {
    mode: raw.mode === 'fixed' ? 'fixed' : 'auto',
    fixedUrl: typeof raw.fixedUrl === 'string' ? raw.fixedUrl : '',
  }
}

/** 合并写入 selection.json；保留未声明的旧字段 */
export function patchSelection(patch) {
  const raw = readSelectionRaw() || {}
  const next = {}
  Object.keys(raw).forEach(function (key) { next[key] = raw[key] })
  Object.keys(patch || {}).forEach(function (key) { next[key] = patch[key] })
  next.schemaVersion = 1
  writeSelectionRaw(next)
  return next
}

/** 只取属于当前配置代数的缓存；损坏或代数不符返回 null（模式/固定项不受影响） */
export function loadSelectionCache(bases, pass) {
  const raw = readSelectionRaw()
  if (!raw) return null
  if (raw.schemaVersion !== 1) return null
  if (raw.configRevision !== revisionOf(bases, pass)) return null
  if (typeof raw.checkedAt !== 'number' || raw.checkedAt <= 0) return null
  return raw
}

export function clearSelection() {
  try {
    ctx.files.write(SELECTION_FILE, '')
  } catch (error) {
    ctx.log.w('qcbooklog: 清空 ' + SELECTION_FILE + ' 失败 ' + describe(error))
  }
}

function decodeStoredBases(text) {
  const parsed = JSON.parse(text)
  if (!Array.isArray(parsed)) throw new Error('不是数组')
  const urls = []
  parsed.forEach(function (item) {
    const result = validateBase(item)
    if (!result.ok) throw new Error(String(item) + '：' + result.error)
    if (urls.indexOf(result.value) < 0) urls.push(result.value)
  })
  if (urls.length < 1 || urls.length > MAX_BASES) throw new Error('地址数量不合法')
  return urls
}

/**
 * 读取当前实例配置。
 *
 * @returns {{ok:true, bases:string[], pass:string, revision:string}
 *          | {ok:false, reason:string, pass:string, bases:string[]}}
 */
export function loadConfig() {
  const pass = String(ctx.credentials.get(SLOT_PASS) || '').trim()
  const stored = ctx.credentials.get(SLOT_BASES)
  const legacyRaw = ctx.credentials.get(SLOT_LEGACY)
  const legacy = legacyRaw ? validateBase(legacyRaw) : { ok: false }
  const legacyValue = legacy.ok ? legacy.value : ''

  if (stored) {
    if (!pass) {
      return { ok: false, reason: '尚未填写访问口令', pass: pass, bases: [] }
    }
    try {
      const bases = decodeStoredBases(stored)
      return {
        ok: true,
        bases: bases,
        pass: pass,
        revision: revisionOf(bases, pass),
      }
    } catch (error) {
      return {
        ok: false,
        reason: '地址配置已损坏，请重新填写后端地址（' + describe(error) + '）',
        pass: pass,
        bases: legacyValue ? [legacyValue] : [],
      }
    }
  }

  // 旧版只有单地址槽：迁移为单元素数组，供新逻辑与回滚共用
  if (legacyValue && pass) {
    const bases = [legacyValue]
    try {
      ctx.credentials.set(SLOT_BASES, JSON.stringify(bases))
    } catch (error) {
      ctx.log.w('qcbooklog: 迁移旧地址失败 ' + describe(error))
    }
    return {
      ok: true,
      bases: bases,
      pass: pass,
      revision: revisionOf(bases, pass),
    }
  }

  return {
    ok: false,
    reason: '尚未填写后端地址与访问口令',
    pass: pass,
    bases: [],
  }
}

/**
 * 保存地址与口令，并同步旧槽。
 *
 * 旧槽镜像规则：固定模式写固定地址，自动模式写列表首项；
 * 测速结果变化不写凭据，避免频繁落库。
 */
export function saveConfig(bases, pass, mode, fixedUrl) {
  const list = (bases || []).slice(0, MAX_BASES)
  if (!list.length) throw new Error('至少需要一个地址')
  ctx.credentials.set(SLOT_BASES, JSON.stringify(list))
  ctx.credentials.set(SLOT_PASS, pass)
  ctx.credentials.set(SLOT_LEGACY, mode === 'fixed' && fixedUrl ? fixedUrl : list[0])
  const raw = readSelectionRaw() || {}
  patchSelection({
    mode: mode === 'fixed' ? 'fixed' : 'auto',
    fixedUrl: mode === 'fixed' ? String(fixedUrl || '') : '',
    configRevision: revisionOf(list, pass),
    checkedAt: 0,
    lastGood: '',
    rtt: null,
    sampleCount: 0,
    failures: 0,
    cooldownUntil: 0,
    manual: null,
    // 保底字段，避免旧文件缺少类型时被当成损坏
    schemaVersion: 1,
    modeSavedAt: Date.now(),
    previousRevision: raw.configRevision || '',
  })
}

export function describe(error) {
  const message = error && error.message ? error.message : String(error)
  return message.length > 120 ? message.slice(0, 120) + '…' : message
}
