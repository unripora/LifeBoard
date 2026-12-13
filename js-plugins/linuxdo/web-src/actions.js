/**
 * 互动动作层（2.3 / 3.2）：点赞、收藏、回复、编辑、删除。
 *
 * 这一层只做「请求 + 结果归一化 + 失败分类」，不碰 DOM；
 * 乐观更新与回滚由视图层持有状态时完成（见 app.js 的 renderPost）。
 *
 * 所有动作都先过 `requireSignedIn()`，未登录直接给出可读错误，
 * 不发无意义的请求（也避免未登录请求触发站点风控计数）。
 */
import { post, put, del, postText, fetchText } from './api.js'
import { requireSignedIn, markBroken } from './auth.js'

/**
 * 把请求异常翻成用户能看懂的话，并顺手标记登录失效。
 *
 * 不能依赖 `instanceof ApiError`：宿主侧如果注入的是另一份模块实例，
 * 原型链对不上会导致所有分类失效、错误被原样抛出。这里按 kind/status 判断。
 */
function fail(error) {
    const kind = error && error.kind
    const status = error && Number(error.status)
    if (error && (kind === 'session' || kind === 'forbidden' || kind === 'network' || status)) {
        if (kind === 'session') {
            markBroken('登录状态已失效')
            return new Error('登录状态已失效，请重新登录后再试')
        }
        if (kind === 'forbidden') return new Error('没有权限执行该操作')
        if (status === 429) return new Error('操作过于频繁，请稍后再试')
        if (kind === 'network') return new Error('网络异常：' + error.message)
        return new Error(error.message || '操作失败')
    }
    return error instanceof Error ? error : new Error(String(error))
}

/**
 * 点赞 / 取消点赞。
 *
 * 站点返回 `actions_summary` 里 id=2（like）的 `acted` 与 `count`，以此为准，
 * 不自己 ±1 猜，避免多人同时点赞时数字漂移。
 */
export async function like(postId, liked) {
    requireSignedIn()
    try {
        const data = await post('/post_actions', {
            id: postId,
            post_action_type_id: 2,
            flag_topic: false,
            undo: !!liked,
        })
        const list = Array.isArray(data) ? data : (data && data.post && data.post.actions_summary) || []
        const summary = list.find((item) => item && item.id === 2) || {}
        return {
            liked: !!summary.acted,
            likes: Number(summary.count || 0),
        }
    } catch (error) {
        throw fail(error)
    }
}

/**
 * 收藏：Discourse 用 PUT `/t/<id>/bookmark`，部分部署走 POST。
 * 先 PUT，非登录类失败（405/404 等）再退回 POST。
 *
 * `bookmarked` 传「目标状态」：调用方要收藏就传 true，要取消就传 false。
 */
export async function bookmark(topicId, bookmarked) {
    requireSignedIn()
    const path = '/t/' + topicId + '/bookmark'
    const payload = { bookmarked: !!bookmarked }
    try {
        await put(path, payload)
    } catch (error) {
        // 登录态失效是终态：换方法重试也只是把一个 403 变成两个
        if (error && error.kind === 'session') throw fail(error)
        try {
            await post(path, payload)
        } catch (second) {
            throw fail(second)
        }
    }
    return { bookmarked: !!bookmarked }
}

/**
 * 回复话题。Discourse 返回 `{ post: {...} }`，其中 `post_number` / `cooked` 可直接插到楼层列表。
 * raw 为 Markdown 原文，站点自己渲染 cooked。
 */
export async function reply(topicId, raw, replyToPostNumber) {
    requireSignedIn()
    const payload = { topic_id: topicId, raw: raw }
    if (replyToPostNumber) payload.reply_to_post_number = replyToPostNumber
    try {
        const data = await post('/posts.json', payload)
        return (data && data.post) || null
    } catch (error) {
        throw fail(error)
    }
}

/** 编辑自己的楼层：PUT `/posts/<id>`，只传 raw */
export async function editPost(postId, raw) {
    requireSignedIn()
    try {
        const data = await put('/posts/' + postId, { post: { raw: raw } })
        return (data && data.post) || null
    } catch (error) {
        throw fail(error)
    }
}

/** 删除自己的楼层：DELETE `/posts/<id>`，body 必带 context 供站点记账 */
export async function deletePost(postId) {
    requireSignedIn()
    try {
        await del('/posts/' + postId, { context: 'plugin', delete: true })
    } catch (error) {
        throw fail(error)
    }
}

/** 文件名里可能出现换行/引号，会破坏 multipart 段头，统一清掉 */
function safeName(name) {
    return String(name || 'image').replace(/[\r\n"]/g, '').slice(-80)
}

/**
 * 上传图片（0.6 / 3.3）。
 *
 * 宿主 `http.fetch` 的请求体是**字符串**（HTTP 层按 UTF-8 编码发送），
 * 二进制图片没法原样塞进去，所以图片按 base64 作为普通表单字段传输。
 *
 * 代价与约束（务必记住）：
 * - base64 后体积 ×1.33，而宿主单次请求体上限 1 MiB，因此图片必须 ≤ 700 KB；
 * - 站点侧若只认 `file` 二进制段，这个接口会返回 422，需改为宿主新增二进制上传能力。
 *
 * 返回站点给出的 Markdown 片段，直接插进正文。
 */
export async function uploadImage(topicId, dataUrl, name) {
    requireSignedIn()
    const matched = /^data:([^;,]+);base64,(.*)$/.exec(String(dataUrl || ''))
    if (!matched) throw new Error('图片内容无法识别')
    const mime = matched[1]
    const base64 = matched[2]
    if (base64.length > 700 * 1024) throw new Error('图片过大，请压缩到 500KB 以内再上传')
    const boundary = '----lifeboard' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10)
    const fileName = safeName(name)
    const parts = [
        '--' + boundary,
        'Content-Disposition: form-data; name="type"',
        '',
        'composer',
        '--' + boundary,
        'Content-Disposition: form-data; name="synchronous"',
        '',
        'true',
        '--' + boundary,
        // filename 与 Content-Type 保留：多数实现会按这两项判断是图片
        'Content-Disposition: form-data; name="file"; filename="' + fileName + '"',
        'Content-Type: ' + mime,
        'Content-Transfer-Encoding: base64',
        '',
        base64,
        '--' + boundary + '--',
        '',
    ]
    const body = parts.join('\r\n')
    try {
        await postText('/uploads.json', body, 'multipart/form-data; boundary=' + boundary)
    } catch (error) {
        throw fail(error)
    }
    try {
        // 上传成功后站点把短链存在会话里，靠 GET 拿回 markdown 片段
        const data = JSON.parse(await fetchText('/uploads/lookup-text.json'))
        const markdown = String((data && (data.markdown || data.url)) || '')
        if (markdown) return markdown
    } catch {
        // 拿不到片段不算上传失败，交给用户自己贴地址
    }
    return ''
}
