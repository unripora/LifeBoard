/**
 * QCBookLog 的鉴权与 HTTP 访问。
 *
 * - 业务请求与会话按「地址 + 口令」隔离，切换候选站点不会串 Cookie
 * - `timeoutMs` 一律是宿主 HTTP 操作的完整总预算（连接、重定向、重试都算）
 * - 探测请求显式 `retry:false`，鉴权成功语义与本插件登录一致：
 *   带 `?t=` 口令返回 302 + Set-Cookie，或未开鉴权时直接 200
 */

import { revisionOf, describe } from './config.js'

const HTTP_TIMEOUT_MS = 4000
const probeAuthed = {}
let authedKey = ''

function sessionName(prefix, base, pass) {
  return prefix + '-' + revisionOf([base], pass).slice(0, 8)
}

function businessSession(base, pass) {
  return sessionName('qc', base, pass)
}

/** 配置或口令变化后调用：旧地址的登录态与探测状态都作废 */
export function resetAuth() {
  authedKey = ''
  Object.keys(probeAuthed).forEach(function (key) { delete probeAuthed[key] })
}

/**
 * 口令换 Cookie。
 *
 * 后端对带 `?t=` 的请求回 302 + Set-Cookie；这一跳必须关掉自动跟随，
 * 否则会被带到前端页面而不是拿到鉴权结果。
 */
export async function ensureAuth(base, pass, timeoutMs) {
  const key = base + '|' + pass
  if (authedKey === key) return
  const res = await ctx.http.request(
    'GET',
    base + '/api/version?t=' + encodeURIComponent(pass),
    null,
    {
      followRedirects: false,
      timeoutMs: Number(timeoutMs) > 0 ? Number(timeoutMs) : HTTP_TIMEOUT_MS,
      retry: false,
      headers: { Accept: 'application/json' },
    },
    businessSession(base, pass)
  )
  if (!(res.ok || res.status === 302)) {
    authedKey = ''
    throw new Error('口令校验失败（HTTP ' + res.status + '）')
  }
  authedKey = key
}

/** 发一次业务请求并把 JSON 解析好；4xx/5xx 不 reject，由调用方按 ok 判定 */
export async function requestApi(base, pass, path, options) {
  const opts = options || {}
  const method = opts.method || 'GET'
  const headers = { Accept: 'application/json' }
  const body = opts.body === undefined ? null : JSON.stringify(opts.body)
  if (body !== null) headers['Content-Type'] = 'application/json'
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : HTTP_TIMEOUT_MS
  const session = businessSession(base, pass)

  await ensureAuth(base, pass, timeoutMs)
  let res = await ctx.http.request(method, base + path, body, {
    headers: headers,
    timeoutMs: timeoutMs,
  }, session)
  // Cookie 被服务端重置（重启换 token / 用户重置口令）时重新换一次再试
  if (res.status === 401) {
    authedKey = ''
    await ensureAuth(base, pass, timeoutMs)
    res = await ctx.http.request(method, base + path, body, {
      headers: headers,
      timeoutMs: timeoutMs,
    }, session)
  }
  if (!res.ok) {
    const text = String(res.body || '').slice(0, 140)
    throw new Error('HTTP ' + res.status + (text ? '：' + text : ''))
  }
  if (!res.body) return null
  try {
    return JSON.parse(res.body)
  } catch (error) {
    throw new Error('返回内容不是 JSON')
  }
}

/**
 * 健康探测：一次完整鉴权 + 轻量读取的耗时（毫秒）。
 *
 * 显式 `retry:false`，禁自动跟随重定向；超时是这一整个候选样本的总预算。
 * QCBookLog 的 `/api/version` 在鉴权后并不稳定（演示服务会回 500），
 * 这里改用插件详情页同样依赖、且带鉴权的 `/api/books/count`，
 * 并校验返回 JSON 的 `count`，不把任意 200 当成健康。
 */
export async function probeOnce(base, pass, timeoutMs) {
  const started = Date.now()
  const session = sessionName('qc-probe', base, pass)
  const balance = function () { return timeoutMs - (Date.now() - started) }

  if (!probeAuthed[session]) {
    if (balance() <= 0) throw new Error('探测超时')
    const auth = await ctx.http.request(
      'GET',
      base + '/api/version?t=' + encodeURIComponent(pass),
      null,
      {
        followRedirects: false,
        timeoutMs: balance(),
        retry: false,
        headers: { Accept: 'application/json' },
      },
      session
    )
    if (auth.status !== 302 && !auth.ok) {
      throw new Error('HTTP ' + auth.status)
    }
    probeAuthed[session] = true
  }

  const left = balance()
  if (left <= 0) throw new Error('探测超时')
  const res = await ctx.http.request(
    'GET',
    base + '/api/books/count',
    null,
    {
      timeoutMs: left,
      retry: false,
      headers: { Accept: 'application/json' },
    },
    session
  )
  if (!res.ok) {
    delete probeAuthed[session]
    throw new Error('HTTP ' + res.status)
  }
  let payload = null
  try {
    payload = JSON.parse(String(res.body || ''))
  } catch (error) {
    delete probeAuthed[session]
    throw new Error('健康响应不是 JSON')
  }
  if (!payload || typeof payload.count !== 'number') {
    delete probeAuthed[session]
    throw new Error('健康响应缺少 count')
  }
  return Date.now() - started
}

export { describe }
