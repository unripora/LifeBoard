/**
 * LINUX DO 站点接口层：请求、CSRF、错误归一化。
 *
 * 所有请求都经宿主 `http.fetch`：宿主按 manifest.httpAllowlist 校验域名，
 * 并把该插件会话 jar 里的 Cookie 自动带上（手动在沉浸页登录后 `_t` 即在此）。
 * 因此这里不接触任何 Cookie，也不需要传 Cookie 头（宿主明确禁止）。
 *
 * 写操作（POST/PUT/DELETE）除登录 Cookie 外还需要站点下发的 CSRF token，
 * 它在页面的 `<meta name="csrf-token">` 或 `/session/csrf.json` 里，见 `ensureCsrf`。
 */
import { SITE, messageOf } from './util.js'

const REQUEST_TIMEOUT_MS = 20000

/** 站点返回的风控/未登录标记：命中即认为会话不可用 */
const SESSION_LOST_MARKERS = ['cf_challenge_unresolved', 'access denied', 'forbidden']

let csrfToken = ''

function call(method, params) {
    if (!window.lifeboard || typeof window.lifeboard.call !== 'function') {
        return Promise.reject(new Error('当前不在 LifeBoard 中运行，无法发起请求'))
    }
    return window.lifeboard.call(method, params)
}

/** 站内相对路径补绝对地址 */
function fullUrl(path) {
    return path.startsWith('http') ? path : SITE + path
}

/**
 * 请求失败统一抛 ApiError，带上 status 与是否登录态问题，供上层决定提示还是引导登录。
 */
export class ApiError extends Error {
    constructor(message, status, kind) {
        super(message)
        this.name = 'ApiError'
        this.status = status || 0
        // 'network' | 'session' | 'forbidden' | 'http' | 'parse'
        this.kind = kind || 'http'
    }
}

/**
 * 发一次请求并返回原始结果（{ ok, status, headers, body, bodyBase64, error }）。
 *
 * 网络层失败由桥 reject，转成 ApiError('network')；HTTP 层的 ok/status 不做判断，
 * 交给调用方或 `fetchJson` 决定。
 */
export async function request(path, options) {
    const opts = options || {}
    let res
    try {
        res = await call('http.fetch', {
            url: fullUrl(path),
            method: opts.method || 'GET',
            headers: Object.assign({ Accept: opts.accept || 'application/json' }, opts.headers || {}),
            body: opts.body,
            timeoutMs: opts.timeoutMs || REQUEST_TIMEOUT_MS,
        })
    } catch (error) {
        throw new ApiError('网络请求失败：' + messageOf(error), 0, 'network')
    }
    if (!res) throw new ApiError('请求无响应', 0, 'network')
    return res
}

/**
 * 把宿主返回的 HTTP 结果转成 ApiError；成功时返回 null。
 *
 * `res.error` 只代表「网络层失败」（桥 reject 或过盾失败标记）；HTTP 状态码
 * 属于业务信息，走 status 分类，不能被 error 先吃掉。
 */
export function errorOf(res) {
    if (res.error) {
        const text = String(res.error)
        const kind = SESSION_LOST_MARKERS.some((marker) => text.toLowerCase().includes(marker)) ? 'session' : 'network'
        return new ApiError(text, res.status || 0, kind)
    }
    if (res.ok === true) return null
    const status = Number(res.status) || 0
    // 403 一律按登录态问题处理：宁可多引导一次重新检测，也不要吞掉失效静默失败
    const kind = status === 403 ? 'session' : 'http'
    return new ApiError('HTTP ' + status, status, kind)
}

/**
 * GET 并解析 JSON
 */
export async function fetchJson(path, options) {
    const res = await request(path, options)
    const failure = errorOf(res)
    if (failure) throw failure
    try {
        return JSON.parse(String(res.body || ''))
    } catch {
        // 过盾失败时站点返回 HTML，这里给能看懂的提示
        throw new ApiError('返回内容不是 JSON：可能被站点风控拦截，请稍后重试', res.status, 'parse')
    }
}

/**
 * GET 原始响应：上传后需要读站点返回的短文本（markdown / html），不是 JSON。
 */
export async function fetchText(path, options) {
    const res = await request(path, options)
    const failure = errorOf(res)
    if (failure) throw failure
    return String(res.body || '')
}

/**
 * 取/复用 CSRF token。
 *
 * Discourse 把 token 放在页面 `<meta name="csrf-token">`；插件页无法读站点页面，
 * 因此统一走 `/session/csrf.json`（返回 `{ csrf: "..." }`），登录态下才可用。
 */
export async function ensureCsrf(force) {
    if (csrfToken && !force) return csrfToken
    const data = await fetchJson('/session/csrf.json')
    const token = data && String(data.csrf || '')
    if (!token) throw new ApiError('无法获取 CSRF token（可能未登录）', 0, 'session')
    csrfToken = token
    return token
}

/** 登录态丢失（重授权后 token 会变）时清掉缓存 */
export function resetCsrf() {
    csrfToken = ''
}

/**
 * 写请求：HTTP 403 时先按「CSRF 可能过期」刷新一次 token 重试，只重试一次。
 *
 * 重试仍 403 才把原始结果交给 errorOf，被转成 kind='session' → 视图层标失效并引导重登。
 *
 * `options.raw` 为真时返回原始响应体文本（站点部分写接口返回纯文本而非 JSON）。
 */
async function write(method, path, payload, retried, options) {
    const opts = options || {}
    const csrf = await ensureCsrf()
    const body = payload === undefined
        ? ''
        : (typeof payload === 'string' ? payload : JSON.stringify(payload))
    const headers = { 'Content-Type': opts.contentType || 'application/json', 'X-CSRF-Token': csrf }
    const res = await request(path, { method, body, headers })
    if (!res.error && res.ok !== true && Number(res.status) === 403 && !retried) {
        resetCsrf()
        return write(method, path, payload, true, opts)
    }
    const failure = errorOf(res)
    if (failure) throw failure
    const text = String(res.body || '')
    if (!text) return null
    if (opts.raw) return text
    try {
        return JSON.parse(text)
    } catch {
        return null
    }
}

export function post(path, payload) {
    return write('POST', path, payload === undefined ? {} : payload, false)
}

export function put(path, payload) {
    return write('PUT', path, payload, false)
}

export function del(path, payload) {
    return write('DELETE', path, payload, false)
}

/**
 * 发原始文本体请求（multipart 上传用）。
 *
 * 宿主 `http.fetch` 按 `contentType` 原样发送 `body` 字符串，
 * 因此 multipart 的边界与各段头都在插件侧拼好，宿主侧无需新增能力。
 */
export function postText(path, body, contentType) {
    return write('POST', path, body, false, { contentType: contentType, raw: true })
}
