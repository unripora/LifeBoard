/**
 * 「我的」数据回写：页面登录/浏览时把统计写进插件缓存，卡片直接读。
 *
 * ## 为什么由页面来取
 *
 * 页面与站点同源，`/session/current.json` 等接口它日常浏览时顺手就能拿到；
 * 等用户回到插件卡片再跨进程取数既慢，又容易被 Cloudflare 判成机器客户端。
 *
 * ## 什么时候同步
 *
 * - 页面启动、登录态变成「已登录」时各一次；
 * - 用户切页（路由变化）时一次；
 * - 全部按 [SYNC_INTERVAL_MS] 节流，避免翻帖子时刷出一串请求。
 *
 * 同步失败一律静默：这是后台补缓存，失败不能打扰浏览。
 */
import { fetchJson } from './api.js'

/** 两次同步的最小间隔：每分钟最多一次，足够卡片「统计时间」保持新鲜 */
const SYNC_INTERVAL_MS = 60 * 1000

/** 已读话题条数：与插件侧 RECENT_LIMIT 保持一致 */
const RECENT_LIMIT = 4

let lastSyncAt = 0
let running = false
let lastUsername = ''

function call(method, params) {
    if (!window.lifeboard || typeof window.lifeboard.call !== 'function') {
        return Promise.reject(new Error('当前不在 LifeBoard 中运行'))
    }
    return window.lifeboard.call(method, params)
}

/** 依次取当前用户、阅读统计、站点总量、已读话题；单条失败不影响其它条 */
async function collect(username) {
    const name = encodeURIComponent(username || '')
    const results = await Promise.allSettled([
        fetchJson('/session/current.json'),
        fetchJson('/u/' + name + '/summary.json'),
        fetchJson('/about.json'),
        fetchJson('/read.json'),
    ])
    const pick = (index) => (results[index].status === 'fulfilled' ? results[index].value : null)
    const me = pick(0)
    if (!me || !me.current_user || !me.current_user.username) return null
    return { me: me.current_user, summary: pick(1), about: pick(2), read: pick(3) }
}

/**
 * 同步一次「我的」数据到插件缓存。
 *
 * @param username 当前登录用户名；传空串表示未登录，直接跳过
 * @param force 为真时忽略节流（登录成功的瞬间必须立刻写一次）
 */
export async function syncProfile(username, force) {
    const name = String(username || '')
    if (!name) return false
    const now = Date.now()
    if (running) return false
    if (!force && now - lastSyncAt < SYNC_INTERVAL_MS) return false

    running = true
    try {
        const data = await collect(name)
        if (!data) return false
        const summary = data.summary || {}
        const topics = Array.isArray(data.read && data.read.topics) ? data.read.topics : []
        const payload = {
            me: data.me,
            // 信任等级只在 summary.json 顶层的 user 段
            user: summary.user || null,
            summary: summary.summary || null,
            about: data.about || null,
            topics: topics.slice(0, RECENT_LIMIT).map((topic) => ({
                topic_id: Number(topic.topic_id || topic.id || 0),
                title: String(topic.title || ''),
                last_read_at: String(topic.last_read_at || topic.bumped_at || ''),
                posts_count: Number(topic.posts_count || 1),
            })),
            at: now,
        }
        await call('plugin.action', { actionId: 'profile-sync', value: JSON.stringify(payload) })
        lastSyncAt = now
        lastUsername = name
        return true
    } catch {
        // 后台补缓存失败不打扰浏览，下一轮再试
        return false
    } finally {
        running = false
    }
}

/** 账号变了就重新算一次，别被上一账号的节流窗口挡住 */
export function noteUsername(username) {
    const name = String(username || '')
    if (name !== lastUsername) lastSyncAt = 0
}
