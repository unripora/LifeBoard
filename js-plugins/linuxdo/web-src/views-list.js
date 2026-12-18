/**
 * 列表视图：话题列表（最新 / 热门 / 收藏 / 历史）+ 单条话题卡片。
 *
 * 卡片同时被列表页和用户主页复用，所以单独放在这里，不要塞回 app.js。
 */
import { h, formatRelative, formatCount, topicHashOf, userHashOf } from './util.js'
import { notifications as notificationsState } from './notify.js'
import { current as authCurrent, recheck as authRecheck, AuthState } from './auth.js'
import { hasVisited, visitedFloor } from './reading.js'
import { state } from './store.js'
import { loadList, switchTab, topBar, stateBlock, moreButton } from './data.js'
import { loadLibrary } from './library.js'

/** 顶部页签定义：前两个是公开列表，后两个需要登录 */
const TABS = [
    ['latest', '最新'],
    ['top', '热门'],
    ['bookmarks', '收藏'],
    ['history', '历史'],
]

function isSignedIn() {
    return authCurrent().state === AuthState.SIGNED_IN
}

/** 切到收藏/历史页签：写回 state.tab 并拉第一页（本地缓存先铺底） */
export function switchLibraryTab(kind) {
    if (state.tab === kind) return
    state.tab = kind
    loadLibrary(kind, { reset: true })
}

function renderListHeader() {
    const bar = topBar('LINUX DO')
    const inbox = h('button', 'icon-button inbox', notificationsState.unread > 0 ? '通知 ' + formatCount(notificationsState.unread) : '通知')
    inbox.type = 'button'
    inbox.addEventListener('click', () => { location.hash = '#/n' })
    bar.firstChild.appendChild(inbox)

    const refresh = h('button', 'icon-button', '刷新')
    refresh.type = 'button'
    refresh.addEventListener('click', () => {
        if (state.tab === 'bookmarks' || state.tab === 'history') {
            // 先重新确认登录态：在沉浸页刚登录完回来时，单靠旧状态会被渲染层判成未登录
            authRecheck().then(() => loadLibrary(state.tab, { reset: true })).catch(() => {})
        } else {
            loadList({ reset: true })
        }
    })
    bar.firstChild.appendChild(refresh)

    const tabs = h('div', 'tabs')
    for (const [key, label] of TABS) {
        const tab = h('button', 'tab' + (state.tab === key ? ' active' : ''), label)
        tab.type = 'button'
        tab.addEventListener('click', () => {
            if (key === 'bookmarks' || key === 'history') switchLibraryTab(key)
            else switchTab(key)
        })
        tabs.appendChild(tab)
    }
    bar.appendChild(tabs)
    return bar
}

export function renderListItem(item) {
    const row = h('div', 'item' + (hasVisited(item.id) ? ' visited' : ''))
    row.tabIndex = 0
    const main = h('div', 'item-main')
    main.appendChild(h('div', 'item-title', item.title))
    const meta = [
        item.category,
        item.author,
        item.lastRead ? '读到 ' + formatRelative(item.lastRead) : '',
        item.bookmarkedAt ? '收藏于 ' + formatRelative(item.bookmarkedAt) : '',
        item.replies > 0 ? item.replies + ' 回复' : '',
        item.views > 0 ? formatCount(item.views) + ' 浏览' : '',
        item.createdAt ? formatRelative(item.createdAt) : '',
    ].filter(Boolean)
    if (meta.length) main.appendChild(h('div', 'item-meta', meta.join(' · ')))
    // 读过的话题给一条续读提示：会话内有效，点进来直接落到上次读到的楼层
    const floor = visitedFloor(item.id)
    if (floor > 0) {
        const resume = h('button', 'item-resume', '读到 #' + floor + '，继续')
        resume.type = 'button'
        resume.addEventListener('click', (event) => {
            event.stopPropagation()
            location.hash = '#/t/' + item.id + '/' + floor
        })
        main.appendChild(resume)
    }
    row.appendChild(main)
    if (item.thumb) {
        const thumb = h('img', 'item-thumb')
        thumb.alt = ''
        thumb.loading = 'lazy'
        // 外链图片可能被宿主 CSP 拦掉：失败就移除，不留破图
        thumb.addEventListener('error', () => thumb.remove(), { once: true })
        thumb.src = item.thumb
        row.appendChild(thumb)
    }
    const open = () => { location.hash = '#/t/' + item.id }
    row.addEventListener('click', open)
    row.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            open()
        }
    })
    return row
}

/**
 * 接管正文里的站内链接：话题链接原地切到页内路由（含楼层锚点），
 * 用户链接切到用户主页，其余站内地址与站外地址一律留在插件内，不把宿主页面导航走。
 *
 * 站点正文里的链接都是绝对地址，直接点会整页跳出插件视图，
 * 而沙箱 `sandbox="allow-scripts"` 下也开不了新窗口，只能给提示或不处理。
 */
export function bindLinks(container) {
    for (const link of Array.from(container.querySelectorAll('a'))) {
        const href = link.getAttribute('href') || ''
        if (!href || href.startsWith('#')) continue
        link.addEventListener('click', (event) => {
            event.preventDefault()
            const hash = topicHashOf(href) || userHashOf(href)
            if (hash) location.hash = hash
        })
    }
}

/** 收藏/历史这类需要登录的页签：未登录时给出引导，不渲染空列表 */
function renderSignedOutBlock(kind) {
    const title = kind === 'bookmarks' ? '收藏' : '浏览历史'
    return stateBlock(
        '需要登录',
        '当前未登录，' + title + '需要登录后查看。请先进入 LINUX DO 沉浸页登录，再回到这里刷新。',
        '重新检测',
        () => {
            authRecheck().then(() => loadLibrary(kind, { reset: true })).catch(() => {})
        },
    )
}

function renderPublicList(list, error, busy, hasMore) {
    const box = h('div', 'list')
    if (!list.length && error) {
        box.appendChild(stateBlock('加载失败', error, '重试', () => loadList({ reset: true })))
    } else if (!list.length && busy) {
        box.appendChild(stateBlock('', '正在加载话题…'))
    } else if (!list.length) {
        box.appendChild(stateBlock('暂无话题', '换个分类或稍后再试', '刷新', () => loadList({ reset: true })))
    } else {
        for (const item of list) box.appendChild(renderListItem(item))
        // 已有内容时「加载更多」失败只在底部提示，不吞掉已加载的条目
        if (error) {
            box.appendChild(stateBlock('加载更多失败', error, '重试', () => loadList({ reset: false })))
        } else if (hasMore) {
            box.appendChild(moreButton('加载更多', busy, () => loadList({ reset: false })))
        }
    }
    return box
}

function renderLibraryBlock(kind) {
    const lib = state.library[kind]
    const box = h('div', 'list')
    if (!isSignedIn()) {
        box.appendChild(renderSignedOutBlock(kind))
        return box
    }
    const label = kind === 'bookmarks' ? '收藏' : '历史'
    if (!lib.items.length && lib.error) {
        box.appendChild(stateBlock('加载失败', lib.error, '重试', () => loadLibrary(kind, { reset: true })))
    } else if (!lib.items.length && lib.loading) {
        box.appendChild(stateBlock('', '正在加载' + label + '…'))
    } else if (!lib.items.length) {
        box.appendChild(stateBlock(
            kind === 'bookmarks' ? '暂无收藏' : '暂无浏览历史',
            kind === 'bookmarks' ? '在话题详情页点「收藏」，这里会列出你收藏的话题' : '读过的帖子会出现在这里，方便回来续读',
            '刷新',
            () => loadLibrary(kind, { reset: true }),
        ))
    } else {
        for (const item of lib.items) box.appendChild(renderListItem(item))
        if (lib.error) {
            box.appendChild(stateBlock('加载更多失败', lib.error, '重试', () => loadLibrary(kind, { reset: false })))
        } else if (lib.hasMore) {
            box.appendChild(moreButton('加载更多', lib.loading, () => loadLibrary(kind, { reset: false })))
        }
    }
    return box
}

export function renderListView() {
    const page = h('div', 'page')
    page.appendChild(renderListHeader())
    const tab = state.tab
    if (tab === 'bookmarks' || tab === 'history') {
        page.appendChild(renderLibraryBlock(tab))
        return page
    }
    page.appendChild(renderPublicList(state.list.items, state.list.error, state.list.loading, state.list.hasMore))
    return page
}
