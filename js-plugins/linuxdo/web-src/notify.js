/**
 * 通知与未读（2.4）。
 *
 * 数据来源 `/notifications.json`：`notifications` 里每条带 `topic_id` / `post_number`
 * 与 `data.display_username` 等字段；`total_rows_notifications` 是全站未读总数，
 * `seen_notification_id` 标记「已读到哪里」。
 *
 * 标记已读用 `PUT /notifications/mark-read`，body 可带 `id`（读到某条）或留空（全读）。
 */
import { fetchJson, put } from './api.js'
import { requireSignedIn } from './auth.js'

/** 通知类型到中文文案：站点文案是英文，这里给移动端更直白的说法 */
const KIND_TEXT = {
    mentioned: '提到了你',
    replied: '回复了你',
    quoted: '引用了你',
    edited: '编辑了楼层',
    liked: '赞了你的楼层',
    private_message: '给你发来私信',
    invited_to_private_message: '邀请你加入私信',
    invitee_accepted: '接受了你的邀请',
    posted: '在话题中发言',
    moved_post: '移动了楼层',
    linked: '链接了你的楼层',
    granted_badge: '授予你徽章',
    bookmark_reminder: '书签提醒',
    watching_category_or_tag: '你关注的分区有新话题',
    new_features: '站点新功能',
    admin_attention: '管理员提醒',
    reaction: '回应了你的楼层',
}

/** 通知没有类型文案时退回站点给的 description */
function kindText(item) {
    const type = String((item && item.notification_type) || '')
    if (KIND_TEXT[type]) return KIND_TEXT[type]
    const data = (item && item.data) || {}
    return String(data.description || type || '新通知')
}

function nameOf(item) {
    const data = (item && item.data) || {}
    return String(data.display_username || data.username || data.original_username || '')
}

/** 把一条通知压成渲染需要的形状 */
function notificationItem(raw) {
    const data = (raw && raw.data) || {}
    const topicId = Number((raw && raw.topic_id) || data.topic_id) || 0
    const postNumber = Number((raw && raw.post_number) || data.post_number) || 0
    return {
        id: Number(raw && raw.id) || 0,
        kind: kindText(raw),
        username: nameOf(raw),
        title: String((raw && raw.topic_title) || data.topic_title || ''),
        topicId: topicId,
        postNumber: postNumber,
        createdAt: String((raw && raw.created_at) || ''),
        read: !!(raw && raw.read),
        // 通知指向的话题没了（被删）就没法直达，直接置灰
        navigable: topicId > 0,
    }
}

export const notifications = {
    items: [],
    unread: 0,
    loading: false,
    error: null,
    // 是否拉过一次，避免每次重绘都请求
    loaded: false,
}

const watchers = new Set()

export function subscribe(listener) {
    watchers.add(listener)
    return () => watchers.delete(listener)
}

function notify() {
    for (const listener of Array.from(watchers)) {
        try {
            listener(notifications)
        } catch {
            // 订阅方异常不影响其它订阅者
        }
    }
}

/** 拉通知列表；每次进入通知页都强制刷新，未读角标才不会停在旧值 */
export async function load(force) {
    if (notifications.loading) return notifications
    if (notifications.loaded && !force) return notifications
    try {
        requireSignedIn()
    } catch (error) {
        notifications.error = error instanceof Error ? error.message : String(error)
        notify()
        return notifications
    }
    notifications.loading = true
    notifications.error = null
    notify()
    try {
        const data = await fetchJson('/notifications.json')
        const list = Array.isArray(data && data.notifications) ? data.notifications : []
        const items = []
        for (const raw of list) {
            if (raw && typeof raw.id === 'number') items.push(notificationItem(raw))
        }
        notifications.items = items
        notifications.unread = Number((data && data.total_rows_notifications) || 0)
        notifications.loaded = true
    } catch (error) {
        notifications.error = error instanceof Error ? error.message : String(error)
    } finally {
        notifications.loading = false
        notify()
    }
    return notifications
}

/** 首次进入时拉一次，供列表页徽标用；失败静默，不打扰浏览 */
export function preload() {
    if (notifications.loaded || notifications.loading) return Promise.resolve(notifications)
    return load(false).catch(() => notifications)
}

/**
 * 标记已读：不传 id 表示全部已读。
 *
 * 站点失败不影响本地体验，本地按「已读」处理，下次刷新以站点为准。
 */
export async function markRead(id) {
    try {
        if (id) await put('/notifications/mark-read', { id: id })
        else await put('/notifications/mark-read', {})
        for (const item of notifications.items) {
            if (!id || item.id === id) item.read = true
        }
        notifications.unread = id ? Math.max(0, notifications.unread - 1) : 0
        notify()
    } catch (error) {
        throw new Error(error instanceof Error ? error.message : String(error))
    }
}
