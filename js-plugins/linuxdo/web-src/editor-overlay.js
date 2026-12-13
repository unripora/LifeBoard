/**
 * 编辑浮层：回复话题 / 编辑楼层。移动端单栏全屏浮层，保存后刷新该楼层内容。
 *
 * 工具栏与序号续接见 editor.js；预览为本地极简渲染，不消耗站点预览接口额度。
 * 收起浮层不会丢内容：草稿在输入时写入 draft.js，下次打开同一目标自动捡回。
 */
import { h, clear, messageOf } from './util.js'
import { fetchJson } from './api.js'
import { reply as replyAction, editPost as editPostAction, uploadImage } from './actions.js'
import { attachEditorTools, renderPreview } from './editor.js'
import { readDraft, saveDraft, clearDraft } from './draft.js'
import { state } from './store.js'
import { postItem, toast } from './data.js'

// 保存成功后需要整页重绘（楼层内容/数量变化）；由入口注入，避免与 store/views 互相 import
let refresh = null
export function setViewRefresher(fn) {
    refresh = fn
}

/**
 * 读文件为 data URL。沙箱是 opaque origin，拿不到可用 Blob URL，
 * 只能把内容转成 base64 交给插件侧继续上传。
 */
function readFileAsDataUrl(file) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result || ''))
        reader.onerror = () => reject(new Error('读取图片失败'))
        reader.readAsDataURL(file)
    })
}

/** 打开编辑浮层：options = { mode: 'reply' | 'edit', post } */
export function openEditor(options) {
    const mode = options.mode
    const post = options.post || null
    const lastFloor = mode === 'reply' ? Number((state.topic.posts[state.topic.posts.length - 1] || {}).postNumber || 0) : 0
    const context = { mode: mode, topicId: state.topic.id, postId: post ? post.id : 0 }
    const overlay = h('div', 'editor-overlay')
    const panel = h('div', 'editor-panel')

    const head = h('div', 'editor-head')
    head.appendChild(h('span', 'editor-title', mode === 'edit' ? '编辑 #' + post.postNumber : '回复话题'))
    const cancel = h('button', 'icon-button', '收起')
    cancel.type = 'button'
    cancel.addEventListener('click', () => overlay.remove())
    head.appendChild(cancel)
    panel.appendChild(head)

    const textarea = h('textarea', 'editor-input')
    textarea.placeholder = mode === 'edit' ? '编辑楼层内容（Markdown）' : '写下你的回复（Markdown）'
    textarea.value = mode === 'edit' ? (post.raw || '') : ''
    panel.appendChild(attachEditorTools(textarea))
    panel.appendChild(textarea)

    // 预览区默认收起，点「预览」现渲染，避免边打字边重建 DOM
    const preview = h('div', 'editor-preview')
    const foot = h('div', 'editor-foot')
    const previewButton = h('button', 'editor-tool', '预览')
    previewButton.type = 'button'
    let previewing = false
    previewButton.addEventListener('click', () => {
        previewing = !previewing
        clear(preview)
        if (previewing) {
            preview.appendChild(renderPreview(textarea.value))
            preview.classList.add('visible')
        } else {
            preview.classList.remove('visible')
        }
    })
    foot.appendChild(previewButton)

    // 选图上传：文件内容读成 data URL，按 multipart 走 http.fetch 发到站点，
    // 成功后把站点返回的 markdown 片段插到光标处（0.6 / 3.3）
    const picker = document.createElement('input')
    picker.type = 'file'
    picker.accept = 'image/*'
    picker.style.display = 'none'
    const imageButton = h('button', 'editor-tool', '图片')
    imageButton.type = 'button'
    imageButton.addEventListener('click', () => picker.click())
    picker.addEventListener('change', () => {
        const file = picker.files && picker.files[0]
        picker.value = ''
        if (file) insertImage(file)
    })
    panel.appendChild(picker)
    foot.appendChild(imageButton)

    async function insertImage(file) {
        // 上限压在 500KB：base64 膨胀 33% 后仍要落在宿主 1MiB 的单请求体上限内
        const maxBytes = 500 * 1024
        if (file.size > maxBytes) {
            toast('图片超过 500KB，请先压缩')
            return
        }
        imageButton.disabled = true
        imageButton.textContent = '上传中…'
        try {
            const dataUrl = await readFileAsDataUrl(file)
            const snippet = await uploadImage(state.topic.id, dataUrl, file.name)
            if (!snippet) {
                toast('上传成功，但没取到图片地址，请到网页端插入')
                return
            }
            const value = String(textarea.value || '')
            const caret = Number(textarea.selectionStart || value.length)
            const insert = (value && !value.endsWith('\n') ? '\n' : '') + snippet + '\n'
            textarea.value = value.slice(0, caret) + insert + value.slice(caret)
            saveDraft(context, textarea.value)
            clear(preview)
            if (previewing) preview.appendChild(renderPreview(textarea.value))
            toast('图片已插入')
        } catch (error) {
            toast(messageOf(error))
        } finally {
            imageButton.disabled = false
            imageButton.textContent = '图片'
        }
    }

    const submit = h('button', 'editor-submit', '发送')
    submit.type = 'button'
    foot.appendChild(submit)
    panel.appendChild(preview)
    panel.appendChild(foot)

    // 草稿捡回：编辑楼层时站点原文优先，只有用户改过才用草稿覆盖
    const saved = readDraft(context)
    if (saved && mode === 'reply') textarea.value = saved
    textarea.addEventListener('input', () => saveDraft(context, textarea.value))

    submit.addEventListener('click', async () => {
        const text = textarea.value.trim()
        if (!text) {
            toast('内容不能为空')
            return
        }
        submit.disabled = true
        submit.textContent = '发送中…'
        try {
            if (mode === 'edit') {
                await editPostAction(post.id, text)
                post.cooked = ''
                // 站点不返回新 cooked 时改为下拉重取：这里用最简单的办法，重新拉一次该楼层
                const refreshed = await fetchJson('/posts/' + post.id + '.json')
                const fresh = refreshed && refreshed.post
                if (fresh) Object.assign(post, postItem(fresh))
                clearDraft(context)
                overlay.remove()
                toast('已保存')
            } else {
                const created = await replyAction(state.topic.id, text, lastFloor)
                clearDraft(context)
                overlay.remove()
                if (created) {
                    const item = postItem(created)
                    if (!state.topic.posts.some((each) => each.postNumber === item.postNumber)) {
                        state.topic.posts.push(item)
                    }
                    state.topic.total = Math.max(state.topic.total, state.topic.posts.length)
                }
                toast('已回复')
            }
            if (refresh) refresh()
        } catch (error) {
            toast(messageOf(error))
            submit.disabled = false
            submit.textContent = '发送'
        }
    })

    overlay.appendChild(panel)
    overlay.addEventListener('click', (event) => {
        if (event.target === overlay) overlay.remove()
    })
    document.body.appendChild(overlay)
    textarea.focus()
}
