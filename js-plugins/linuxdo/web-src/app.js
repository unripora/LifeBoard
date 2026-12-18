/**
 * LINUX DO 网页视图入口：路由 + 渲染编排 + 启动。
 *
 * 运行在宿主的 iframe 沙箱里（sandbox="allow-scripts"，opaque origin）：
 * - 不能直连网络，所有请求都走 window.lifeboard.call('http.fetch')，
 *   域名白名单由 manifest.httpAllowlist 在宿主侧校验；
 * - 沙箱里没有可用的持久化，状态只放在内存，页面重载即回到第一页；
 * - 路由用 location.hash（#/list、#/t/<id>、#/t/<id>/<楼层>、#/u/<用户名>、#/n），
 *   刷新后能回到同一页；收藏/历史是列表页的页签（state.tab = bookmarks | history）。
 *
 * 模块划分：
 * - store.js          共享 state + render 注入点（打破循环依赖）
 * - data.js           取数、数据整形、顶栏与通用占位块
 * - library.js        收藏 / 浏览历史取数、分页、本地首屏缓存
 * - views-list.js     话题列表 + 收藏/历史页签 + 话题卡片（用户页复用）
 * - views-topic.js    话题详情、点赞/收藏/删除
 * - views-user.js     用户主页
 * - views-notify.js   通知列表
 * - editor-overlay.js 回复/编辑浮层（含选图上传）
 * - sync.js          登录/浏览时把「我的」统计写进插件缓存
 */
import { clear } from './util.js'
import { current as authCurrent, subscribe as authSubscribe, refresh as authRefresh, recheck as authRecheck, AuthState } from './auth.js'
import { preload as preloadNotify, subscribe as notifySubscribe } from './notify.js'
import { resetReading } from './reading.js'
import { clearAllDrafts } from './draft.js'
import { clearLibraryCache, loadLibrary, resetLibraryState } from './library.js'
import { state, setRenderer, render } from './store.js'
import { loadList, loadTopic, loadUser, loadNotifications } from './data.js'
import { renderListView } from './views-list.js'
import { renderTopicView } from './views-topic.js'
import { renderUserView } from './views-user.js'
import { renderNotifyView } from './views-notify.js'
import { openEditor, setViewRefresher } from './editor-overlay.js'
import { syncProfile, noteUsername } from './sync.js'

// ---------------------------------------------------------------- 路由

function parseHash() {
    const text = String(location.hash || '').replace(/^#/, '')
    const parts = text.split('/').filter(Boolean)
    if (!parts.length) return { name: 'list' }
    if (parts[0] === 'n') return { name: 'notify' }
    if (parts[0] === 't' && parts[1]) {
        return { name: 'topic', id: Number(parts[1]) || 0, floor: Number(parts[2]) || 0 }
    }
    if (parts[0] === 'u' && parts[1]) return { name: 'user', username: decodeURIComponent(parts[1]) }
    return { name: 'list' }
}

/** 跳到话题详情并定位到指定楼层（没有则停在顶部） */
function scrollToFloor(floor) {
    if (!floor) return
    const target = document.querySelector('.post[data-floor="' + floor + '"]')
    if (target && typeof target.scrollIntoView === 'function') {
        target.scrollIntoView({ block: 'start' })
    }
}

function renderRoute() {
    const app = document.getElementById('app')
    if (!app) return
    checkAccountSwitch()
    const route = state.route
    if (route.name === 'topic') {
        clear(app)
        app.appendChild(renderTopicView(openEditor))
        return
    }
    if (route.name === 'user') {
        clear(app)
        app.appendChild(renderUserView())
        return
    }
    if (route.name === 'notify') {
        clear(app)
        app.appendChild(renderNotifyView())
        return
    }
    clear(app)
    app.appendChild(renderListView())
}

/** 路由变化时的取数：只在「目标对象变了」时拉，重绘不算 */
function syncRoute(previous, next) {
    if (next.name === 'topic') {
        const sameTopic = previous.name === 'topic' && previous.id === next.id
        if (!sameTopic) loadTopic(next.id, true)
        else if (previous.floor !== next.floor) scrollToFloor(next.floor)
        return
    }
    if (next.name === 'user') {
        if (previous.name !== 'user' || previous.username !== next.username) loadUser(next.username, true)
        return
    }
    if (next.name === 'notify') {
        loadNotifications(true).catch(() => {})
        return
    }
    // 回到列表：已有内容就不重拉，避免返回时白屏闪一下；收藏/历史页签按当前页签各自取数
    if (state.tab === 'bookmarks' || state.tab === 'history') {
        loadLibrary(state.tab, { reset: true })
        return
    }
    if (!state.list.items.length) loadList({ reset: true })
}

function onHashChange() {
    const next = parseHash()
    const previous = state.route
    state.route = next
    syncRoute(previous, next)
    render()
    // 翻页即顺手刷新一次统计（内部按分钟节流），保证卡片「统计时间」不过期
    syncProfile(authCurrent().username, false).catch(() => {})
}

/**
 * 账号切换：站点 cookie 变了就清掉与账号相关的会话数据。
 *
 * 草稿与阅读位置都按账号区分，换号后继续用会串号，必须清。
 */
let lastUsername = null
function checkAccountSwitch() {
    const name = authCurrent().username || ''
    if (name === lastUsername) return
    const first = lastUsername === null
    lastUsername = name
    if (!first) {
        resetReading()
        clearAllDrafts()
        // 收藏/历史按账号取数：换号时清掉本地缓存与内存列表，避免串号
        clearLibraryCache()
        resetLibraryState()
    }
}

// ---------------------------------------------------------------- 启动

let started = false

function init() {
    if (started) return
    started = true
    setRenderer(renderRoute)
    setViewRefresher(renderRoute)
    window.addEventListener('hashchange', onHashChange)
    state.route = parseHash()
    // 登录态是「一切写操作」的前置，先探测一次；失败也要继续渲染只读内容
    authRefresh().catch(() => {})
    // 登录态确认后补一次通知预载：首屏 authRefresh 与 preload 并发，
    // 抢跑时会被判「未登录」而失败，这里兜住那一次
    authSubscribe((snapshot) => {
        renderRoute()
        checkAccountSwitch()
        if (snapshot.state === AuthState.SIGNED_IN) {
            preloadNotify().catch(() => {})
            // 登录成功瞬间立刻写一次缓存：卡片不必等用户翻页就能读到数据
            noteUsername(snapshot.username)
            syncProfile(snapshot.username, true).catch(() => {})
            // 登录态晚于页签点击确认：当前就在收藏/历史页签时补拉一次
            if (state.route.name === 'list' && (state.tab === 'bookmarks' || state.tab === 'history')) {
                loadLibrary(state.tab, { reset: true })
            }
        }
    })
    // 通知是异步拉回来的：未读数变化要重绘一次顶栏徽标
    notifySubscribe(() => { renderRoute() })
    authRecheck().catch(() => {})
    syncRoute({ name: '' }, state.route)
    renderRoute()
    preloadNotify().catch(() => {})
    // 折叠/退出时强制同步一次，卡片数据跟随用户浏览行为
    const syncOnHide = () => {
        const name = authCurrent().username
        if (name) syncProfile(name, true).catch(() => {})
    }
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) syncOnHide()
    })
    window.addEventListener('pagehide', syncOnHide)
}

init()
