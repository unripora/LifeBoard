/**
 * 站内图片取回：宿主页 CSP 不放行外站 `<img src>`，所有图片都得经 `http.fetch`
 * 取回二进制后转成 data URL 再塞进 `<img>`。
 *
 * 单独成文件的原因：详情页与用户主页都要用，且缓存策略（去重、上限）与业务无关。
 */
import { SITE } from './util.js'

/** 单图上限 4 MiB：超过就放弃，避免把宿主内存撑爆 */
const IMAGE_LIMIT_BYTES = 4 * 1024 * 1024

/** 已转好的图片缓存：同一张图在多次翻页里出现不重复取 */
const cache = new Map()

/** 从响应头里挑 Content-Type，宿主下发的 header 名大小写不固定 */
function mimeOf(headers) {
    if (!headers || typeof headers !== 'object') return ''
    for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === 'content-type') return String(headers[key] || '').split(';')[0].trim()
    }
    return ''
}

/** 响应体转 data URL：空体积或超过单图上限一律返回空串，交给调用方降级 */
function toDataUrl(bodyBase64, headers) {
    const base64 = String(bodyBase64 || '')
    if (!base64) return ''
    if (base64.length > IMAGE_LIMIT_BYTES * 4 / 3) return ''
    return 'data:' + (mimeOf(headers) || 'image/png') + ';base64,' + base64
}

function fullUrl(path) {
    return path.startsWith('http') ? path : SITE + path
}

/**
 * 取一张站内图并转 data URL，失败返回空串。
 *
 * 结果（含空串）都进缓存：同一张坏图不反复请求，避免图片多的话题无限重试。
 */
export async function fetchImageDataUrl(path) {
    const url = fullUrl(path)
    if (cache.has(url)) return cache.get(url)
    const task = (async () => {
        if (!window.lifeboard || typeof window.lifeboard.call !== 'function') return ''
        const res = await window.lifeboard.call('http.fetch', {
            url,
            method: 'GET',
            headers: { Accept: 'image/*' },
            timeoutMs: 20000,
        }).catch(() => null)
        if (!res || res.error || res.ok !== true) return ''
        return toDataUrl(res.bodyBase64, res.headers)
    })()
    cache.set(url, task)
    return task
}

/**
 * 头像等小图同理，但不进缓存：站点头像地址自带版本参数，重复概率低，
 * 缓存反而会越积越多。
 */
export async function fetchAvatarDataUrl(path) {
    const url = fullUrl(path)
    if (!window.lifeboard || typeof window.lifeboard.call !== 'function') return ''
    const res = await window.lifeboard.call('http.fetch', {
        url,
        method: 'GET',
        headers: { Accept: 'image/*' },
        timeoutMs: 20000,
    }).catch(() => null)
    if (!res || res.error || res.ok !== true) return ''
    return toDataUrl(res.bodyBase64, res.headers)
}
