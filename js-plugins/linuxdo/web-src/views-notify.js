/**
 * 通知视图：列表 + 全部已读。
 *
 * 点一条通知先标记该条已读，再跳到对应楼层；话题已被删除的通知置灰不可点。
 */
import { h, messageOf, formatRelative } from './util.js'
import { notifications as notificationsState, markRead as markReadNotification } from './notify.js'
import {
    loadNotifications,
    markAllRead,
    topBar,
    stateBlock,
    toast,
} from './data.js'

function renderNotifyItem(item) {
    const row = h('div', 'notice' + (item.read ? '' : ' unread') + (item.navigable ? '' : ' disabled'))
    const head = h('div', 'notice-head')
    head.appendChild(h('span', 'notice-kind', item.kind))
    if (item.username) head.appendChild(h('span', 'notice-user', item.username))
    head.appendChild(h('span', 'notice-time', formatRelative(item.createdAt)))
    row.appendChild(head)
    if (item.title) row.appendChild(h('div', 'notice-title', item.title))
    if (!item.navigable) {
        row.appendChild(h('div', 'notice-meta', '话题已不可访问'))
        return row
    }
    row.tabIndex = 0
    const open = () => {
        if (!item.read) markReadNotification(item.id).catch(() => {})
        location.hash = item.postNumber ? '#/t/' + item.topicId + '/' + item.postNumber : '#/t/' + item.topicId
    }
    row.addEventListener('click', open)
    row.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            open()
        }
    })
    return row
}

export function renderNotifyView() {
    const bar = topBar('通知')
    const back = h('button', 'icon-button back', '‹ 返回')
    back.type = 'button'
    back.addEventListener('click', () => { location.hash = '#/list' })
    bar.firstChild.insertBefore(back, bar.firstChild.firstChild)
    if (notificationsState.unread > 0) {
        const all = h('button', 'icon-button', '全部已读')
        all.type = 'button'
        all.addEventListener('click', () => {
            markAllRead().catch((error) => toast(messageOf(error)))
        })
        bar.firstChild.appendChild(all)
    }

    const page = h('div', 'page')
    page.appendChild(bar)
    const body = h('div', 'list')
    if (notificationsState.error) {
        body.appendChild(stateBlock('加载失败', notificationsState.error, '重试', () => loadNotifications(true)))
    } else if (!notificationsState.items.length && notificationsState.loading) {
        body.appendChild(stateBlock('', '正在加载通知…'))
    } else if (!notificationsState.items.length) {
        body.appendChild(stateBlock('暂无通知', '有人回复、提到你或点赞时会出现在这里'))
    } else {
        for (const item of notificationsState.items) body.appendChild(renderNotifyItem(item))
    }
    page.appendChild(body)
    return page
}
