/**
 * 收藏与浏览历史：列表取数、分页、本地首屏缓存。
 *
 * 两个列表都来自站点登录接口（匿名拿不到）：
 * - 收藏：`/u/<用户名>/bookmarks.json?page=N`，返回 `user_bookmarks` + `bookmarks[]`
 * - 历史：`/read.json?page=N`，返回 `topics[]`
 *
 * 缓存用内存 Map（模块级，随页面存活）：sandbox="allow-scripts" 是不透明 origin，
 * localStorage / sessionStorage 一律抛 SecurityError，不能用。首屏先铺上次结果，
 * 后台刷新；key 带用户名，账号切换时由 app.js 调 [clearLibraryCache] 清掉旧账号数据。
 */
import { messageOf } from './util.js'
import { current as authCurrent, AuthState } from './auth.js'
import { fetchJson } from './api.js'
import { state, render } from './store.js'
import { loadCategories } from './data.js'

const CACHE_PREFIX = 'linuxdo.lib.v1.'
const PAGE_SIZE_HINT = 10

function emptyList() {
    return { items: [], page: 0, hasMore: true, loading: false, error: null, loaded: false }
}

function cacheKey(kind, username) {
    return CACHE_PREFIX + kind + '.' + username
}

const memoryCache = new Map()

function readCache(kind, username) {
    if (!username) return null
    const data = memoryCache.get(cacheKey(kind, username))
    return data && Array.isArray(data.items) ? data : null
}

function writeCache(kind, username, list) {
    if (!username) return
    memoryCache.set(cacheKey(kind, username), {
        items: list.items.slice(0, 60), hasMore: list.hasMore, at: Date.now(),
    })
}

/** 账号切换时清掉所有列表缓存，避免上一个账号的收藏/历史串号 */
export function clearLibraryCache() {
    memoryCache.clear()
}

function signedInName() {
    const session = authCurrent()
    return session.state === AuthState.SIGNED_IN ? session.username : ''
}

// ---------------------------------------------------------------- 映射

/** 历史 `/read.json` 的一条话题；字段兜底缺省值 */
function readItemOf(raw) {
    return {
        id: Number(raw.topic_id || raw.id || 0),
        title: String(raw.title || ''),
        category: '',
        author: '',
        replies: 0,
        views: 0,
        thumb: '',
        createdAt: '',
        lastRead: String(raw.last_read_at || raw.bumped_at || ''),
        bookmarkedAt: '',
    }
}

/** 收藏 `/u/<name>/bookmarks.json` 的一条；收藏项可能嵌 topic 对象，也可能字段平铺 */
function bookmarkItemOf(raw, categories) {
    const topic = raw && typeof raw.topic === 'object' && raw.topic ? raw.topic : raw || {}
    const id = Number(raw.topic_id || topic.id || 0)
    const categoryId = Number(topic.category_id || 0)
    return {
        id,
        title: String(topic.title || raw.title || '收藏 #' + id),
        category: (categories && categories[categoryId]) || '',
        author: '',
        replies: Number(topic.reply_count || 0),
        views: Number(topic.views || 0),
        thumb: '',
        createdAt: String(topic.created_at || ''),
        lastRead: '',
        bookmarkedAt: String(raw.bookmarked_at || ''),
    }
}

// ---------------------------------------------------------------- 取数

/**
 * 拉一页收藏或历史。
 *
 * reset=true 切到该页签/刷新，用缓存铺底（列表为空时才铺）再拉第一页；
 * reset=false 是「加载更多」。未登录时清空列表，不发必然失败的请求。
 */
export async function loadLibrary(kind, options) {
    const reset = !!(options && options.reset)
    const list = state.library[kind]
    const username = signedInName()
    const name = kind === 'bookmarks' ? 'bookmarks' : 'history'
    // 未登录直接落空态，不发必然失败的请求；正在加载时忽略重复触发
    if (!username) {
        if (list.items.length || list.error || !list.loaded) {
            resetLibraryState()
            render()
        }
        return
    }
    if (list.loading) return
    if (reset) {
        // 缓存只铺底已有内容；正在显示的旧数据不因刷新被清空，避免页面闪白
        const cached = readCache(name, username)
        if (cached && !list.items.length) {
            list.items = cached.items
            list.hasMore = cached.hasMore !== false
        }
    }
    list.loading = true
    render()
    const page = reset ? 1 : list.page + 1
    const encoded = encodeURIComponent(username)
    const path = kind === 'bookmarks'
        ? '/u/' + encoded + '/bookmarks.json?page=' + page
        : '/read.json?page=' + page
    try {
        const [data, categories] = await Promise.all([fetchJson(path), loadCategories()])
        const raw = kind === 'bookmarks'
            ? (Array.isArray(data && data.user_bookmarks) ? data.user_bookmarks
                : Array.isArray(data && data.bookmarks) ? data.bookmarks : [])
            : (Array.isArray(data && data.topics) ? data.topics : [])
        const items = []
        for (const entry of raw) {
            if (!entry) continue
            const item = kind === 'bookmarks' ? bookmarkItemOf(entry, categories) : readItemOf(entry)
            if (item.id && !items.some((existing) => existing.id === item.id)) items.push(item)
        }
        // 分页期间账号被切换：丢弃旧账号的结果（finally 仍会收尾 loading）
        if (signedInName() !== username) return
        if (reset) list.items = items
        else {
            for (const item of items) {
                if (!list.items.some((existing) => existing.id === item.id)) list.items.push(item)
            }
        }
        list.page = page
        // 历史接口不返回「是否还有下一页」：条数达到一页才提示可继续加载
        list.hasMore = items.length >= PAGE_SIZE_HINT
        list.error = null
        list.loaded = true
        writeCache(name, username, list)
    } catch (error) {
        // 已有内容（缓存铺底或「加载更多」前）保留，只在空列表时展示错误
        if (!list.items.length) list.error = messageOf(error)
        list.loaded = true
    } finally {
        list.loading = false
        render()
    }
}

/** 账号变化时重置两个列表的内存状态（配合 clearLibraryCache） */
export function resetLibraryState() {
    state.library.bookmarks = emptyList()
    state.library.history = emptyList()
}

/** 收藏/取消收藏后，把该话题从本地收藏列表移除或标为最新 */
export function noteBookmarkChanged(topicId, bookmarked) {
    const list = state.library.bookmarks
    const index = list.items.findIndex((item) => item.id === topicId)
    if (!bookmarked) {
        if (index >= 0) list.items.splice(index, 1)
        writeCache('bookmarks', signedInName(), list)
    } else if (index >= 0) {
        // 重新收藏：移到顶部，下次刷新站点会给出准确顺序
        const [item] = list.items.splice(index, 1)
        list.items.unshift(item)
        writeCache('bookmarks', signedInName(), list)
    }
}

export { emptyList }
