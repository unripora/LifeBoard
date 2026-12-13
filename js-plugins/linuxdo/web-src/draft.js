/**
 * 草稿与本地偏好（3.4）。
 *
 * 沙箱里没有可用的持久化通道（宿主的 storage 能力只对插件 JS 侧开放），
 * 所以这里只做**页面会话内存活**：收起编辑器、切换话题、站内跳转后
 * 还能把没发出去的内容捡回来。页面重新加载即清空，符合「清数据即清空」。
 *
 * key 约定：
 * - `reply:<topicId>` 回复某话题
 * - `edit:<postId>`   编辑某楼层
 */

const drafts = new Map()

function keyOf(context) {
    if (!context) return ''
    if (context.mode === 'edit' && context.postId) return 'edit:' + context.postId
    if (context.mode === 'reply' && context.topicId) return 'reply:' + context.topicId
    return ''
}

export function readDraft(context) {
    const key = keyOf(context)
    if (!key) return ''
    return drafts.get(key) || ''
}

/** 存草稿；空内容等价于清掉，避免「删光了还能捡回来」 */
export function saveDraft(context, text) {
    const key = keyOf(context)
    if (!key) return
    const value = String(text || '')
    if (value.trim()) drafts.set(key, value)
    else drafts.delete(key)
}

export function clearDraft(context) {
    const key = keyOf(context)
    if (key) drafts.delete(key)
}

/** 账号切换 / 退出登录时清空：草稿里可能含上一个账号的私密内容 */
export function clearAllDrafts() {
    drafts.clear()
}
