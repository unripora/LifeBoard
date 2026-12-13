/**
 * 网页视图的通用工具：DOM 构造、文案格式化、地址补全。
 *
 * 这里只放与业务无关的纯函数，页面状态与请求都在 app.js 里。
 */

/** 站点根地址：只在这里出现一次，接口路径都相对它拼接 */
export const SITE = 'https://linux.do'

/** 建元素：className 与文本都可选，避免到处写三行 */
export function h(tag, className, text) {
    const node = document.createElement(tag)
    if (className) node.className = className
    if (text !== undefined && text !== null) node.textContent = String(text)
    return node
}

export function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild)
}

export function messageOf(error) {
    return error instanceof Error ? error.message : String(error)
}

/** 相对时间：列表与楼层共用，超过一年的直接给年数 */
export function formatRelative(iso) {
    const time = Date.parse(String(iso || ''))
    if (!Number.isFinite(time)) return ''
    const diff = Date.now() - time
    if (diff < 60 * 1000) return '刚刚'
    if (diff < 60 * 60 * 1000) return Math.floor(diff / 60000) + ' 分钟前'
    if (diff < 24 * 60 * 60 * 1000) return Math.floor(diff / 3600000) + ' 小时前'
    if (diff < 30 * 24 * 60 * 60 * 1000) return Math.floor(diff / 86400000) + ' 天前'
    if (diff < 365 * 24 * 60 * 60 * 1000) return Math.floor(diff / (30 * 86400000)) + ' 个月前'
    return Math.floor(diff / (365 * 86400000)) + ' 年前'
}

/** 浏览数等大数字压缩成「1.2 万」，保持元信息一行放得下 */
export function formatCount(value) {
    const n = Number(value)
    if (!Number.isFinite(n) || n <= 0) return '0'
    if (n >= 10000) return (n / 10000).toFixed(1).replace(/\.0$/, '') + ' 万'
    if (n >= 1000) return (n / 1000).toFixed(1).replace(/\.0$/, '') + ' 千'
    return String(n)
}

/** 站内相对地址补成绝对地址；Discourse 的图片常用 //host 或 /uploads 形式 */
export function absoluteUrl(value) {
    const text = String(value || '').trim()
    if (!text) return ''
    if (/^https?:\/\//i.test(text)) return text
    if (text.startsWith('//')) return 'https:' + text
    if (text.startsWith('/')) return SITE + text
    return SITE + '/' + text
}

/**
 * 把站内地址压成站内位置（`/t/123` 形式），站外地址返回空串。
 *
 * 宿主只认「站内位置」而不是完整地址：站点域名由插件在 `webPage` 里拼，
 * 宿主侧不感知目标站点。`||` 开头的协议相对地址按当前站点的 https 处理。
 */
export function siteLocation(value) {
    const text = absoluteUrl(value)
    if (!text) return ''
    const lower = text.toLowerCase()
    if (!lower.startsWith(SITE + '/') && lower !== SITE) return ''
    const rest = text.slice(SITE.length)
    return rest.startsWith('/') ? rest : '/'
}

/**
 * 站内话题地址 → `#/t/<id>[/<楼层>]`，其余（用户主页、分类、站外）返回空串。
 *
 * 返回空串表示「这一跳不该由页内路由接管」，调用方据此决定是否整体跳转。
 */
export function topicHashOf(value) {
    const location = siteLocation(value)
    const match = /^\/t\/(?:[^/]+\/)?(\d+)(?:\/(\d+))?/.exec(location)
    if (!match) return ''
    return '#/t/' + match[1] + (match[2] ? '/' + match[2] : '')
}

/**
 * 站内用户地址 → `#/u/<用户名>`，其余（话题、分类、站外）返回空串。
 *
 * 同时支持 `/u/<名>` 与 `/u/<名>/summary` 两种写法：后者只取用户名部分，
 * 页内统一落到用户主页。
 */
export function userHashOf(value) {
    const location = siteLocation(value)
    const match = /^\/u\/([^/?#]+)/.exec(location)
    if (!match) return ''
    return '#/u/' + match[1]
}
