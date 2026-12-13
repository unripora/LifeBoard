/**
 * 列表视图：话题列表（最新 / 热门）+ 单条话题卡片。
 *
 * 卡片同时被列表页和用户主页复用，所以单独放在这里，不要塞回 app.js。
 */
import { h, formatRelative, formatCount, topicHashOf, userHashOf } from './util.js'
import { notifications as notificationsState } from './notify.js'
import { hasVisited, visitedFloor } from './reading.js'
import { state } from './store.js'
import { loadList, switchTab, topBar, stateBlock, moreButton } from './data.js'

function renderListHeader() {
    const bar = topBar('LINUX DO')
    const inbox = h('button', 'icon-button inbox', notificationsState.unread > 0 ? '通知 ' + formatCount(notificationsState.unread) : '通知')
    inbox.type = 'button'
    inbox.addEventListener('click', () => { location.hash = '#/n' })
    bar.firstChild.appendChild(inbox)

    const refresh = h('button', 'icon-button', '刷新')
    refresh.type = 'button'
    refresh.addEventListener('click', () => loadList({ reset: true }))
    bar.firstChild.appendChild(refresh)

    const tabs = h('div', 'tabs')
    const options = [['latest', '最新'], ['top', '热门']]
    for (const [key, label] of options) {
        const tab = h('button', 'tab' + (state.tab === key ? ' active' : ''), label)
        tab.type = 'button'
        tab.addEventListener('click', () => switchTab(key))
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
        item.replies + ' 回复',
        formatCount(item.views) + ' 浏览',
        formatRelative(item.createdAt),
    ].filter(Boolean)
    main.appendChild(h('div', 'item-meta', meta.join(' · ')))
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

export function renderListView() {
    const page = h('div', 'page')
    page.appendChild(renderListHeader())

    const list = h('div', 'list')
    const items = state.list.items
    const busy = state.list.loading
    if (!items.length && state.list.error) {
        list.appendChild(stateBlock('加载失败', state.list.error, '重试', () => loadList({ reset: true })))
    } else if (!items.length && busy) {
        list.appendChild(stateBlock('', '正在加载话题…'))
    } else if (!items.length) {
        list.appendChild(stateBlock('暂无话题', '换个分类或稍后再试', '刷新', () => loadList({ reset: true })))
    } else {
        for (const item of items) list.appendChild(renderListItem(item))
        // 已有内容时「加载更多」失败只在底部提示，不吞掉已加载的条目
        if (state.list.error) {
            list.appendChild(stateBlock('加载更多失败', state.list.error, '重试', () => loadList({ reset: false })))
        } else if (state.list.hasMore) {
            list.appendChild(moreButton('加载更多', busy, () => loadList({ reset: false })))
        }
    }
    page.appendChild(list)
    return page
}
