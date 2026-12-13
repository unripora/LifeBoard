/**
 * 用户主页：资料卡 + 近期话题。话题卡片复用列表视图的 renderListItem。
 */
import { h, formatCount } from './util.js'
import { fetchAvatarDataUrl } from './media.js'
import { state } from './store.js'
import { loadUser, topBar, stateBlock } from './data.js'
import { renderListItem } from './views-list.js'

/** 资料卡里的一行键值；值为空时整行不渲染，避免出现「信任等级：0」这类噪音 */
function infoRow(label, value) {
    if (!value) return null
    const row = h('div', 'info-row')
    row.appendChild(h('span', 'info-label', label))
    row.appendChild(h('span', 'info-value', value))
    return row
}

function renderUserProfile(profile) {
    const card = h('section', 'profile-card')
    const avatar = h('img', 'profile-avatar')
    avatar.alt = ''
    if (profile.avatar) {
        avatar.addEventListener('error', () => avatar.remove(), { once: true })
        fetchAvatarDataUrl(profile.avatar).then((dataUrl) => {
            if (dataUrl && avatar.isConnected) avatar.src = dataUrl
            else if (avatar.isConnected) avatar.remove()
        }).catch(() => avatar.remove())
    } else {
        avatar.remove()
    }
    card.appendChild(avatar)
    const main = h('div', 'profile-main')
    main.appendChild(h('h2', 'profile-name', profile.name || profile.username))
    if (profile.name && profile.username) main.appendChild(h('div', 'profile-handle', '@' + profile.username))
    if (profile.title) main.appendChild(h('div', 'profile-title', profile.title))
    card.appendChild(main)

    const stats = h('div', 'profile-stats')
    const entries = [
        ['话题', formatCount(profile.topicsCount)],
        ['回复', formatCount(profile.postsCount)],
        ['获赞', formatCount(profile.likesReceived)],
    ]
    for (const [label, value] of entries) {
        const box = h('div', 'stat')
        box.appendChild(h('div', 'stat-value', value))
        box.appendChild(h('div', 'stat-label', label))
        stats.appendChild(box)
    }
    card.appendChild(stats)

    const extra = h('div', 'profile-extra')
    const rows = [
        infoRow('信任等级', profile.trustLevel > 0 ? 'L' + profile.trustLevel : ''),
        infoRow('徽章', profile.badge),
        infoRow('加入', profile.createdAt ? new Date(profile.createdAt).toLocaleDateString('zh-CN') : ''),
    ]
    for (const row of rows) if (row) extra.appendChild(row)
    if (extra.childNodes.length) card.appendChild(extra)
    return card
}

export function renderUserView() {
    const user = state.user
    const bar = topBar(user.profile ? (user.profile.name || user.profile.username) : (user.username || '用户'))
    const back = h('button', 'icon-button back', '‹ 返回')
    back.type = 'button'
    back.addEventListener('click', () => { history.length > 1 ? history.back() : (location.hash = '#/list') })
    bar.firstChild.insertBefore(back, bar.firstChild.firstChild)

    const page = h('div', 'page')
    page.appendChild(bar)

    const body = h('div', 'posts')
    if (user.profile) body.appendChild(renderUserProfile(user.profile))
    if (user.error && !user.topics.length) {
        body.appendChild(stateBlock('加载失败', user.error, '重试', () => loadUser(user.username, true)))
        page.appendChild(body)
        return page
    }
    if (!user.profile && !user.topics.length && user.loading) {
        body.appendChild(stateBlock('', '正在加载用户资料…'))
        page.appendChild(body)
        return page
    }

    body.appendChild(h('h3', 'section-title', '近期话题'))
    if (!user.topics.length) {
        body.appendChild(stateBlock('暂无话题', '该用户近期没有公开的话题创建记录'))
    } else {
        for (const item of user.topics) body.appendChild(renderListItem(item))
    }
    page.appendChild(body)
    return page
}
