/**
 * 阅读位置与已读标记（3.4）。
 *
 * 沙箱没有持久化通道，记录只活在本页面会话里：
 * - `位置`：话题 id → 读到的楼层号，回列表时展示「读到 #N」，再次进入可续读；
 * - `已读`：已看过的话题 id 集合，列表里标题降权、不重复提示。
 *
 * 退出插件视图即清空，属有意为之（不留跨账号串号的风险）。
 */

/** topicId -> 楼层号 */
const positions = new Map()
/** 已读过的话题 id（进入详情并成功加载过第一页即算） */
const visited = new Set()

export function markVisited(topicId, floor) {
    if (!topicId) return
    visited.add(topicId)
    const current = Number(positions.get(topicId) || 0)
    const next = Math.max(current, Number(floor || 0))
    if (next > 0) positions.set(topicId, next)
}

export function visitedFloor(topicId) {
    return Number(positions.get(topicId) || 0)
}

export function hasVisited(topicId) {
    return visited.has(topicId)
}

/** 账号切换 / 退出登录时清空：不能让上一个账号的阅读痕迹留在下一个账号的列表里 */
export function resetReading() {
    positions.clear()
    visited.clear()
}
