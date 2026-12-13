/**
 * 帖子正文（cooked HTML）的基础清洗。
 *
 * 目标不是完整还原 Discourse 的渲染，而是「保留常见结构、去掉可执行内容」：
 * - 移除 script/style/iframe 等危险标签；
 * - 只保留白名单属性，on* 事件与 style 一律没有机会出现；
 * - 链接只接受 http(s)/#，图片接受 http(s)/data:image；
 * - 产物是 DocumentFragment，调用方直接 append，不经过 innerHTML。
 */

import { absoluteUrl, siteLocation, topicHashOf, SITE } from './util.js'

/** 正文允许保留的标签：够表达帖子内容，又不会带来布局失控 */
const ALLOWED_TAGS = new Set([
    'p', 'br', 'div', 'span', 'strong', 'b', 'em', 'i', 'u', 's', 'del', 'sub', 'sup', 'small', 'mark',
    'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'blockquote', 'kbd',
    'ul', 'ol', 'li', 'code', 'pre', 'a', 'img',
    'table', 'thead', 'tbody', 'tr', 'td', 'th',
    'details', 'summary',
])

/** 整体丢弃的标签：脚本、样式、嵌页、表单控件都不该出现在正文里 */
const DROP_TAGS = new Set([
    'script', 'style', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet',
    'form', 'input', 'textarea', 'select', 'option', 'button', 'link', 'meta', 'base',
    'svg', 'math', 'video', 'audio', 'source', 'track', 'noscript', 'template', 'canvas',
])

/** 属性白名单：不在表里的属性（含全部 on* 事件）一律丢掉 */
const ALLOWED_ATTRS = {
    a: ['href', 'title'],
    img: ['src', 'alt', 'width', 'height'],
    ol: ['start'],
    td: ['colspan', 'rowspan'],
    th: ['colspan', 'rowspan'],
}

/** 链接协议过滤：javascript:/vbscript:/data: 与站内相对地址分别处理 */
function safeHref(value) {
    const text = String(value || '').trim()
    if (!text) return ''
    if (text.startsWith('#')) return text
    if (/^(javascript|vbscript|data):/i.test(text)) return ''
    return absoluteUrl(text)
}

function safeSrc(value) {
    const text = String(value || '').trim()
    if (!text) return ''
    if (/^(javascript|vbscript):/i.test(text)) return ''
    // data:image 在宿主 CSP 里是放行的，且不会执行脚本
    if (/^data:image\//i.test(text)) return text
    if (/^data:/i.test(text)) return ''
    return absoluteUrl(text)
}

/**
 * 用 DOMParser 解析后逐节点重建：合法标签保留、未列入白名单的标签
 * 降级为透明容器（内容保留）、危险标签整段丢弃。
 */
export function sanitizeHtml(html) {
    const output = document.createDocumentFragment()
    if (!html) return output
    const doc = new DOMParser().parseFromString(String(html), 'text/html')
    for (const child of Array.from(doc.body.childNodes)) output.appendChild(cleanNode(child))
    return output
}

function cleanNode(node) {
    // 文本节点原样保留
    if (node.nodeType === 3) return document.createTextNode(node.nodeValue || '')
    // 注释、CDATA 等非元素节点直接丢掉
    if (node.nodeType !== 1) return document.createDocumentFragment()
    const tag = String(node.tagName || '').toLowerCase()
    if (DROP_TAGS.has(tag)) return document.createDocumentFragment()
    const kept = ALLOWED_TAGS.has(tag)
    const box = kept ? document.createElement(tag) : document.createDocumentFragment()
    if (kept) copyAttributes(tag, node, box)
    for (const child of Array.from(node.childNodes)) box.appendChild(cleanNode(child))
    return box
}

function copyAttributes(tag, from, to) {
    const allowed = ALLOWED_ATTRS[tag]
    if (!allowed) return
    for (const name of allowed) {
        const value = from.getAttribute(name)
        if (value === null) continue
        if (tag === 'a' && name === 'href') {
            const href = safeHref(value)
            if (!href) continue
            to.setAttribute('href', href)
            // iframe 里没有弹窗权限，target 只是语义；真正的出入口由宿主决定
            to.setAttribute('rel', 'noreferrer noopener')
            continue
        }
        if (tag === 'img' && name === 'src') {
            const src = safeSrc(value)
            if (!src) continue
            to.setAttribute('src', src)
            to.setAttribute('loading', 'lazy')
            continue
        }
        to.setAttribute(name, value)
    }
    if (tag === 'img') to.classList.add('post-img')
}

/**
 * 图片处理：站内图先走宿主 `http.fetch` 转 data URL（不受 CSP 限制），
 * 站外图与转换失败的图保留直连尝试，失败即移除，不留破图占位。
 *
 * 宿主页 CSP 只放行插件协议与 `data:` / `blob:`，直连外站 `<img src>` 必被拦。
 * 转换失败时**不改动 src**：原地址留在页面上，`error` 事件负责收尾。
 */
export function bindImages(container, loadImage) {
    const isProxied = typeof loadImage === 'function'
    for (const img of Array.from(container.querySelectorAll('img.post-img'))) {
        const src = img.getAttribute('src') || ''
        img.addEventListener('error', () => img.remove(), { once: true })
        if (!isProxied || !shouldProxyImage(src)) continue
        loadImage(src).then((dataUrl) => {
            if (!dataUrl || !img.isConnected) return
            img.src = dataUrl
        }).catch(() => {})
    }
}

/** 站内图片是否需要走宿主取图：站外图不代理，避免白名单外的请求 */
export function shouldProxyImage(value) {
    return siteLocation(value) !== ''
}

/** 站点根地址，供调用方拼取图地址 */
export { SITE }
