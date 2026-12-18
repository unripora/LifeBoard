/**
 * 话题详情视图：楼层渲染 + 点赞 / 收藏 / 删除 / 回复入口。
 *
 * 只用回调解耦（`onReply`），不直接 import 编辑浮层，避免
 * views-topic ↔ editor-overlay 之间形成循环依赖。
 */
import { h, messageOf, formatRelative } from './util.js'
import { sanitizeHtml, bindImages } from './sanitize.js'
import { fetchImageDataUrl } from './media.js'
import { like as likeAction, bookmark as bookmarkAction, deletePost as deletePostAction } from './actions.js'
import { state, render } from './store.js'
import { loadTopic, topBar, stateBlock, moreButton, toast } from './data.js'
import { noteBookmarkChanged } from './library.js'
import { bindLinks } from './views-list.js'

/** 列表页返回：地址已经是 #/list 时直接重绘，避免同一 hash 不触发 hashchange */
export function goList() {
    if (location.hash === '#/list') render()
    else location.hash = '#/list'
}

function renderPost(post, onReply) {
    const article = h('article', 'post')
    article.setAttribute('data-floor', String(post.postNumber))
    const head = h('div', 'post-head')
    // 用户名可点进用户主页；站内用户地址只在这里拼，宿主不感知
    const user = h('button', 'post-user', post.username || '匿名')
    user.type = 'button'
    if (post.username) {
        user.addEventListener('click', () => { location.hash = '#/u/' + post.username })
    } else {
        user.disabled = true
    }
    head.appendChild(user)
    head.appendChild(h('span', 'post-floor', '#' + post.postNumber))
    head.appendChild(h('span', 'post-time', formatRelative(post.createdAt)))
    article.appendChild(head)
    if (post.replyTo) article.appendChild(h('div', 'post-reply', '回复 #' + post.replyTo))
    const body = h('div', 'post-body')
    body.appendChild(sanitizeHtml(post.cooked))
    bindImages(body, fetchImageDataUrl)
    bindLinks(body)
    article.appendChild(body)

    // 楼层操作条：点赞全局可用（需登录），编辑/删除只对站点标记 can_edit 的楼层出现
    const foot = h('div', 'post-foot')
    const likeButton = h('button', 'post-action like' + (post.liked ? ' active' : ''), '♥ ' + post.likes)
    likeButton.type = 'button'
    likeButton.addEventListener('click', () => doLike(post, likeButton))
    foot.appendChild(likeButton)
    if (post.canEdit) {
        const editButton = h('button', 'post-action', '编辑')
        editButton.type = 'button'
        editButton.addEventListener('click', () => onReply({ mode: 'edit', post: post }))
        foot.appendChild(editButton)
        const deleteButton = h('button', 'post-action danger', '删除')
        deleteButton.type = 'button'
        deleteButton.addEventListener('click', () => doDeletePost(post, article))
        foot.appendChild(deleteButton)
    }
    article.appendChild(foot)
    return article
}

/**
 * 点赞：先按本地状态翻转（乐观更新），失败再回滚并提示。
 *
 * 成功后以站点返回的 likes/liked 为准，不保留本地推测值——
 * 多人同时点赞时站点数字才是准确的。
 */
async function doLike(post, button) {
    if (button.disabled) return
    const before = { liked: post.liked, likes: post.likes }
    post.liked = !before.liked
    post.likes = Math.max(0, before.likes + (post.liked ? 1 : -1))
    paintLike(button, post)
    button.disabled = true
    try {
        const result = await likeAction(post.id, before.liked)
        post.liked = result.liked
        post.likes = result.likes
    } catch (error) {
        post.liked = before.liked
        post.likes = before.likes
        toast(messageOf(error))
    } finally {
        button.disabled = false
        paintLike(button, post)
    }
}

function paintLike(button, post) {
    button.textContent = '♥ ' + post.likes
    button.classList.toggle('active', post.liked)
}

/**
 * 删除楼层：二次确认后调站点接口，成功就从列表里移除该楼层。
 *
 * 这里不重拉整页：删除后站点分页会重排，重拉可能让用户位置跳动；
 * 本地移除并相应减少 total 即可，下次翻页会拿到站点的最新顺序。
 */
async function doDeletePost(post, article) {
    if (!window.confirm('确定删除 #' + post.postNumber + ' 这层吗？删除后不可恢复。')) return
    try {
        await deletePostAction(post.id)
    } catch (error) {
        toast(messageOf(error))
        return
    }
    const index = state.topic.posts.indexOf(post)
    if (index >= 0) state.topic.posts.splice(index, 1)
    state.topic.total = Math.max(0, state.topic.total - 1)
    article.remove()
    toast('已删除')
}

/** 收藏：同样先乐观翻转，失败回滚。bookmarkAction 的第二个参数是目标状态，传翻转后的值 */
async function doBookmark(button) {
    if (button.disabled) return
    const before = state.topic.bookmarked
    state.topic.bookmarked = !before
    paintBookmark(button)
    button.disabled = true
    try {
        const result = await bookmarkAction(state.topic.id, state.topic.bookmarked)
        state.topic.bookmarked = result.bookmarked
        // 收藏列表已加载过：取消收藏的立刻从列表移除，重新收藏的挪到顶部
        noteBookmarkChanged(state.topic.id, result.bookmarked)
        toast(result.bookmarked ? '已收藏' : '已取消收藏')
    } catch (error) {
        state.topic.bookmarked = before
        toast(messageOf(error))
    } finally {
        button.disabled = false
        paintBookmark(button)
    }
}

function paintBookmark(button) {
    button.textContent = state.topic.bookmarked ? '已收藏' : '收藏'
    button.classList.toggle('active', state.topic.bookmarked)
}

/**
 * 渲染话题详情。`onReply(options)` 由入口传入（打开编辑浮层）：
 * mode='reply' 回复整帖，mode='edit' 编辑指定楼层。
 */
export function renderTopicView(onReply) {
    const bar = topBar(state.topic.title || '话题')
    const back = h('button', 'icon-button back', '‹ 返回')
    back.type = 'button'
    back.addEventListener('click', goList)
    bar.firstChild.insertBefore(back, bar.firstChild.firstChild)

    const bookmark = h('button', 'icon-button bookmark' + (state.topic.bookmarked ? ' active' : ''), state.topic.bookmarked ? '已收藏' : '收藏')
    bookmark.type = 'button'
    bookmark.addEventListener('click', () => doBookmark(bookmark))
    bar.firstChild.appendChild(bookmark)

    const page = h('div', 'page')
    page.appendChild(bar)

    const body = h('div', 'posts')
    const posts = state.topic.posts
    const busy = state.topic.loading
    if (state.topic.error && !posts.length) {
        body.appendChild(stateBlock('加载失败', state.topic.error, '重试', () => loadTopic(state.topic.id, true)))
    } else if (!posts.length && busy) {
        body.appendChild(stateBlock('', '正在加载楼层…'))
    } else if (!posts.length) {
        body.appendChild(stateBlock('没有楼层', '这个话题暂时没有可显示的内容'))
    } else {
        for (const post of posts) body.appendChild(renderPost(post, onReply))
        if (state.topic.error) {
            body.appendChild(stateBlock('加载更多失败', state.topic.error, '重试', () => loadTopic(state.topic.id, false)))
        }
        if (state.topic.hasMore) {
            body.appendChild(moreButton('加载更多楼层', busy, () => loadTopic(state.topic.id, false)))
        }
    }
    // 回复入口常驻页底：未登录也可点，点了会先提示去登录
    const replyButton = h('button', 'reply-fab', '回复')
    replyButton.type = 'button'
    replyButton.addEventListener('click', () => onReply({ mode: 'reply', post: null }))
    body.appendChild(replyButton)
    page.appendChild(body)
    return page
}
