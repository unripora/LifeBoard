/**
 * 取数层：把站点接口的原始数据压成视图层直接可用的形状。
 *
 * 只负责「拿数据 + 写进 state + 触发重绘」，不碰 DOM 细节；
 * 视图层（views-*.js）负责渲染，两者通过 store.js 的 state 通讯。
 */
import { h, clear, messageOf, formatRelative, formatCount, absoluteUrl } from './util.js'
import { current as authCurrent, recheck as authRecheck, AuthState } from './auth.js'
import { fetchJson } from './api.js'
import { markVisited } from './reading.js'
import { notifications as notificationsState, load as loadNotify, markRead as markReadNotification } from './notify.js'
import { state, render } from './store.js'

const PAGE_SIZE_HINT = 25

// ---------------------------------------------------------------- 分类

/** 分类名只用于装饰，取不到不算错误，缓存空表避免反复请求 */
export async function loadCategories() {
    if (state.categories) return state.categories
    try {
        const data = await fetchJson('/categories.json')
        const list = data && data.category_list && data.category_list.categories
        const map = {}
        if (Array.isArray(list)) {
            for (const item of list) {
                if (item && typeof item.id === 'number') map[item.id] = String(item.name || '')
            }
        }
        state.categories = map
    } catch {
        state.categories = {}
    }
    return state.categories
}

function categoryName(categoryId) {
    return (state.categories && state.categories[categoryId]) || ''
}

// ---------------------------------------------------------------- 通用映射

/** latest.json / top.json 都带 users，用来把 posters 里的 user_id 还原成用户名 */
function usersOf(data) {
    const map = {}
    const list = data && data.users
    if (Array.isArray(list)) {
        for (const user of list) {
            if (user && typeof user.id === 'number') map[user.id] = String(user.username || '')
        }
    }
    return map
}

function authorOf(topic, users) {
    const posters = Array.isArray(topic.posters) ? topic.posters : []
    for (const poster of posters) {
        if (poster && users[poster.user_id]) return users[poster.user_id]
    }
    return ''
}

/** 把接口返回的话题压成渲染需要的形状，字段缺失一律给安全默认值 */
function topicItem(raw, users) {
    return {
        id: Number(raw.id),
        title: String(raw.title || ''),
        category: categoryName(raw.category_id),
        author: authorOf(raw, users),
        replies: Number(raw.reply_count || 0),
        views: Number(raw.views || 0),
        thumb: raw.image_url ? absoluteUrl(raw.image_url) : '',
        createdAt: String(raw.created_at || ''),
    }
}

/** 把一条楼层压成渲染需要的形状 */
export function postItem(raw) {
    const actions = Array.isArray(raw.actions_summary) ? raw.actions_summary : []
    const likeSummary = actions.find((item) => item && item.id === 2) || {}
    return {
        id: Number(raw.id || 0),
        postNumber: Number(raw.post_number),
        username: String(raw.username || ''),
        createdAt: String(raw.created_at || ''),
        cooked: String(raw.cooked || ''),
        raw: String(raw.raw || ''),
        replyTo: raw.reply_to_post_number ? Number(raw.reply_to_post_number) : 0,
        likes: Number(likeSummary.count || raw.like_count || 0),
        liked: !!likeSummary.acted,
        // 站点直接告诉我们「能不能编辑」，比本地比对用户名可靠（管理员也能编辑他人）
        canEdit: !!raw.can_edit,
    }
}

// ---------------------------------------------------------------- 列表

/**
 * 拉一页列表。
 *
 * reset=true 表示切 tab / 刷新 / 首次进入；reset=false 是「加载更多」。
 * 失败时保留已有条目（加载更多场景），只在底部给出错误块。
 */
export async function loadList(options) {
    const reset = !!(options && options.reset)
    if (state.list.loading) return
    if (reset) state.list = { items: [], page: 0, hasMore: true, loading: true, error: null }
    else state.list.loading = true
    render()

    const page = reset ? 0 : state.list.page
    const path = state.tab === 'top'
        ? '/top.json?period=weekly&page=' + page
        : '/latest.json?page=' + page
    try {
        // 分类名与列表并行拉：分类失败不影响列表
        const results = await Promise.all([fetchJson(path), loadCategories()])
        const data = results[0]
        const topicList = data && data.topic_list
        const topics = topicList && Array.isArray(topicList.topics) ? topicList.topics : []
        const users = usersOf(data)
        const items = []
        for (const topic of topics) {
            if (topic && typeof topic.id === 'number') items.push(topicItem(topic, users))
        }
        state.list.items = reset ? items : state.list.items.concat(items)
        state.list.page = page + 1
        // more_topics_url 是 Discourse 给出的「还有下一页」信号；没有时按条数兜底
        const more = topicList && typeof topicList.more_topics_url === 'string' && topicList.more_topics_url.length > 0
        state.list.hasMore = more ? true : items.length >= PAGE_SIZE_HINT
        state.list.error = null
    } catch (error) {
        state.list.error = messageOf(error)
    } finally {
        state.list.loading = false
        render()
    }
}

/** 切换「最新 / 热门」：同一 tab 不重复请求 */
export function switchTab(key) {
    if (state.tab === key) return
    state.tab = key
    loadList({ reset: true })
}

// ---------------------------------------------------------------- 话题与楼层

function emptyTopic(id) {
    return {
        id: id, title: '', posts: [], page: 0, hasMore: false, total: 0,
        loading: false, error: null, bookmarked: false,
    }
}

/**
 * 拉一页楼层：/t/<id>.json?page=1 是第一页，page=2 起是后续楼层。
 * 按 post_number 去重，避免站点返回重叠分页时出现重复楼层。
 */
export async function loadTopic(id, reset) {
    const topic = state.topic
    if (topic.loading) return
    if (reset) Object.assign(topic, emptyTopic(id))
    topic.loading = true
    render()

    const page = reset ? 1 : topic.page + 1
    try {
        const data = await fetchJson('/t/' + id + '.json?page=' + page)
        const stream = data && data.post_stream
        const posts = stream && Array.isArray(stream.posts) ? stream.posts : []
        topic.title = String((data && data.title) || topic.title)
        topic.total = Number((data && data.posts_count) || 0) || topic.posts.length + posts.length
        topic.bookmarked = !!data.bookmarked
        const seen = {}
        for (const post of topic.posts) seen[post.postNumber] = true
        for (const raw of posts) {
            if (!raw || typeof raw.post_number !== 'number') continue
            const post = postItem(raw)
            if (seen[post.postNumber]) continue
            seen[post.postNumber] = true
            topic.posts.push(post)
        }
        topic.page = page
        // 站点可能返回空页（楼层被删），此时按「没有更多」收敛，避免死循环
        topic.hasMore = posts.length > 0 && topic.posts.length < topic.total
        topic.error = null
        // 读到的楼层以当前加载到的最深一页为准，回列表可续读
        const last = topic.posts[topic.posts.length - 1]
        if (last) markVisited(topic.id, last.postNumber)
    } catch (error) {
        topic.error = messageOf(error)
    } finally {
        topic.loading = false
        render()
    }
}

// ---------------------------------------------------------------- 用户

function emptyUser(username) {
    return { username: username, profile: null, topics: [], loading: false, error: null }
}

/** 头像地址：站点头像走 /user_avatar/... 相对路径，统一补成绝对地址 */
function avatarUrl(template, size) {
    const text = String(template || '')
    if (!text) return ''
    // 模板里是 {size} 占位：取 120（2 倍屏的 60px 卡片头像）
    return absoluteUrl(text.replace('{size}', String(size || 120)))
}

/**
 * 把 /u/<name>.json 压成资料卡片需要的数据。
 *
 * 站点对匿名访问只返回公开字段；登录态缺字段时按「未填写」跳过，不留空行。
 */
function profileOf(data) {
    const info = (data && data.user) || {}
    const stats = info.stats || {}
    const badge = Array.isArray(info.badges) && info.badges.length ? String(info.badges[0].name || '') : ''
    return {
        username: String(info.username || ''),
        name: String(info.name || ''),
        title: String(info.title || ''),
        avatar: avatarUrl(info.avatar_template, 120),
        createdAt: String(info.created_at || ''),
        lastSeen: String(info.last_seen_at || ''),
        trustLevel: Number(info.trust_level || 0),
        topicsCount: Number(stats.topics_created || 0),
        postsCount: Number(stats.post_count || 0),
        likesReceived: Number(stats.likes_received || 0),
        badge: badge,
    }
}

/**
 * 用户主页：资料与近期话题并发拉取。
 *
 * 话题列表用 `/topics/created-by/<name>.json`，它按创建时间倒序，
 * 正好对应「近期话题」；资料拉失败时仍展示话题列表。
 */
export async function loadUser(username, reset) {
    const user = state.user
    if (user.loading) return
    if (reset) Object.assign(user, emptyUser(username))
    user.loading = true
    render()

    const name = encodeURIComponent(username)
    const [profileResult, topicsResult] = await Promise.allSettled([
        fetchJson('/u/' + name + '.json'),
        fetchJson('/topics/created-by/' + name + '.json'),
    ])
    if (profileResult.status === 'fulfilled') {
        user.profile = profileOf(profileResult.value)
        if (user.profile.username) user.username = user.profile.username
    }
    if (topicsResult.status === 'fulfilled') {
        const data = topicsResult.value
        const topics = (data && data.topic_list && data.topic_list.topics) || []
        const users = usersOf(data)
        user.topics = []
        for (const raw of topics) {
            if (!raw || typeof raw.id !== 'number') continue
            user.topics.push(topicItem(raw, users))
        }
    }
    // 两条都失败才算失败：任何一条成功都还有内容可看
    if (profileResult.status === 'rejected' && topicsResult.status === 'rejected') {
        user.error = messageOf(profileResult.reason)
    } else {
        user.error = null
    }
    user.loading = false
    render()
}

// ---------------------------------------------------------------- 视图层共用的取数/提示

/** 刷新通知列表（进入通知页时调用） */
export function loadNotifications(force) {
    return loadNotify(force).catch(() => notificationsState)
}

/** 全部标为已读：站点调用失败也把本地状态清掉，下次进页面会以站点为准 */
export async function markAllRead() {
    await markReadNotification(0)
    render()
    toast('已全部标为已读')
}

/** 轻量提示条：2.5s 后自动消失，不做队列，后到的提示直接顶掉前一条 */
let toastTimer = 0
export function toast(text) {
    if (!text) return
    let node = document.getElementById('toast')
    if (!node) {
        node = h('div', 'toast')
        node.id = 'toast'
        document.body.appendChild(node)
    }
    node.textContent = text
    node.classList.add('show')
    clearTimeout(toastTimer)
    toastTimer = setTimeout(() => { if (node) node.classList.remove('show') }, 2500)
}

// ---------------------------------------------------------------- 顶栏（各视图共用）

/**
 * 登录态提示条：只在「未登录 / 失效」时出现。
 *
 * 刻意不提供「一键登录」按钮：系统浏览器授权本轮按用户要求缓做，
 * 登录动作统一引导到沉浸页手动完成（见 manifest.web.external）。
 */
function authBanner() {
    const session = authCurrent()
    if (session.state === AuthState.SIGNED_IN || session.state === AuthState.UNKNOWN || session.state === AuthState.CHECKING) {
        return null
    }
    const broken = session.state === AuthState.BROKEN
    const text = broken
        ? '登录状态已失效' + (session.reason ? '（' + session.reason + '）' : '')
        : '未登录：点赞、回复、收藏需要先登录'
    const banner = h('div', 'auth-banner' + (broken ? ' broken' : ''))
    banner.appendChild(h('span', 'auth-text', text))
    const retry = h('button', 'auth-action', '重新检测')
    retry.type = 'button'
    retry.addEventListener('click', () => { authRecheck().catch(() => {}) })
    banner.appendChild(retry)
    return banner
}

export function topBar(title) {
    const bar = h('header', 'bar')
    const row = h('div', 'bar-top')
    row.appendChild(h('h1', 'bar-title', title))
    bar.appendChild(row)
    // 登录态条：未登录/失效时插到顶栏下方，提示用户去沉浸页处理
    const banner = authBanner()
    if (banner) bar.appendChild(banner)
    return bar
}

/** 空态 / 错误 / 加载态统一的占位块 */
export function stateBlock(title, detail, actionLabel, onAction) {
    const box = h('div', 'state')
    if (title) box.appendChild(h('div', 'state-title', title))
    if (detail) box.appendChild(h('div', 'state-detail', detail))
    if (actionLabel) {
        const button = h('button', 'state-action', actionLabel)
        button.type = 'button'
        button.addEventListener('click', onAction)
        box.appendChild(button)
    }
    return box
}

/** 「加载更多」按钮，加载中置灰且不重复绑定 */
export function moreButton(label, busy, onLoad) {
    const button = h('button', 'more', busy ? '加载中…' : label)
    button.type = 'button'
    button.disabled = !!busy
    if (!busy) button.addEventListener('click', onLoad)
    return button
}

export { formatRelative, formatCount, messageOf, clear, h }
