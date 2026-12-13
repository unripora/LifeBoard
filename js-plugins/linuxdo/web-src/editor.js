/**
 * Markdown 编辑增强（3.1）：工具栏、序号续接、快捷键。
 *
 * 预览不走 `/posts/preview.json`（它会消耗站点风控额度），改用本地极简渲染：
 * 只处理引用、标题、列表、行内代码与链接，够用户确认结构即可；
 * 真正的渲染结果仍以发送后站点返回的 `cooked` 为准。
 */
import { h } from './util.js'

/** 工具栏动作：`before/after` 是插入到选区前后的包裹串，`line` 表示按行前缀处理 */
const TOOLS = [
    { label: '粗体', before: '**', after: '**', placeholder: '粗体' },
    { label: '斜体', before: '*', after: '*', placeholder: '斜体' },
    { label: '引用', line: '> ', placeholder: '引用' },
    { label: '代码', line: '    ', placeholder: '代码' },
    { label: '列表', line: '- ', placeholder: '列表项' },
    { label: '链接', before: '[', after: '](https://)', placeholder: '链接文字' },
]

function placeCaret(textarea, start, end) {
    textarea.focus()
    if (typeof textarea.setSelectionRange === 'function') {
        textarea.setSelectionRange(start, end)
    }
}

/** 包裹选区：没有选区时插入占位文字并选中它，方便直接覆盖输入 */
function wrapSelection(textarea, before, after, placeholder) {
    const value = String(textarea.value || '')
    const start = Number(textarea.selectionStart || 0)
    const end = Number(textarea.selectionEnd || 0)
    const selected = value.slice(start, end) || placeholder
    textarea.value = value.slice(0, start) + before + selected + after + value.slice(end)
    const from = start + before.length
    placeCaret(textarea, from, from + selected.length)
}

/** 行前缀：选区覆盖的每一行都加上前缀，已加过的不重复加 */
function prefixLines(textarea, prefix, placeholder) {
    const value = String(textarea.value || '')
    const start = Number(textarea.selectionStart || 0)
    const end = Number(textarea.selectionEnd || 0)
    const lineStart = value.lastIndexOf('\n', Math.max(0, start - 1)) + 1
    const lineEndAt = value.indexOf('\n', end)
    const lineEnd = lineEndAt === -1 ? value.length : lineEndAt
    const block = value.slice(lineStart, lineEnd) || placeholder
    const next = block.split('\n').map((line) => (line.startsWith(prefix) ? line : prefix + line)).join('\n')
    textarea.value = value.slice(0, lineStart) + next + value.slice(lineEnd)
    placeCaret(textarea, lineStart + next.length, lineStart + next.length)
}

function applyTool(textarea, tool) {
    if (tool.line) prefixLines(textarea, tool.line, tool.placeholder)
    else wrapSelection(textarea, tool.before, tool.after, tool.placeholder)
    textarea.dispatchEvent(new Event('input'))
}

/**
 * 回车续接引用/列表前缀。
 *
 * 空行（只有前缀）上回车视为退出该结构：清掉前缀让用户回到普通段落，
 * 否则用户会被困在列表里出不来。
 */
function handleEnter(textarea, event) {
    const value = String(textarea.value || '')
    const caret = Number(textarea.selectionStart || 0)
    const lineStart = value.lastIndexOf('\n', Math.max(0, caret - 1)) + 1
    const line = value.slice(lineStart, caret)
    const match = /^(\s*(?:>\s*|[-*]\s+|\d+\.\s+))/.exec(line)
    if (!match) return
    event.preventDefault()
    const prefix = match[1]
    const content = line.slice(prefix.length)
    if (!content.trim()) {
        textarea.value = value.slice(0, lineStart) + value.slice(caret)
        placeCaret(textarea, lineStart, lineStart)
        textarea.dispatchEvent(new Event('input'))
        return
    }
    let next = prefix
    const ordered = /^(\s*)(\d+)\.\s+$/.exec(prefix)
    if (ordered) next = ordered[1] + (Number(ordered[2]) + 1) + '. '
    const insert = '\n' + next
    textarea.value = value.slice(0, caret) + insert + value.slice(caret)
    placeCaret(textarea, caret + insert.length, caret + insert.length)
    textarea.dispatchEvent(new Event('input'))
}

/**
 * 极简 Markdown 预览：只处理块级引用/标题/列表与行内代码/粗体/链接。
 *
 * 全部按文本节点重建，不拼 HTML 字符串，正文里的 `<script>` 只会当普通文字显示。
 */
export function renderPreview(markdown) {
    const box = h('div', 'preview')
    const lines = String(markdown || '').split('\n')
    let list = null
    const inline = (parent, text) => {
        // 行内元素按出现顺序切开，其余部分保持纯文本
        const pattern = /(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\([^)]+\))/g
        let last = 0
        let match
        while ((match = pattern.exec(text)) !== null) {
            if (match.index > last) parent.appendChild(document.createTextNode(text.slice(last, match.index)))
            const token = match[0]
            if (token.startsWith('`')) parent.appendChild(h('code', '', token.slice(1, -1)))
            else if (token.startsWith('**')) parent.appendChild(h('strong', '', token.slice(2, -2)))
            else {
                const parts = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token)
                const link = h('a', '', parts ? parts[1] : token)
                if (parts) link.setAttribute('href', parts[2])
                parent.appendChild(link)
            }
            last = match.index + token.length
        }
        if (last < text.length) parent.appendChild(document.createTextNode(text.slice(last)))
    }
    for (const raw of lines) {
        const line = raw.replace(/\s+$/, '')
        const listItem = /^\s*[-*]\s+(.*)$/.exec(line)
        if (listItem) {
            if (!list) {
                list = h('ul', 'preview-list')
                box.appendChild(list)
            }
            const item = h('li')
            inline(item, listItem[1])
            list.appendChild(item)
            continue
        }
        list = null
        if (!line.trim()) continue
        if (line.startsWith('> ')) {
            const quote = h('blockquote', 'preview-quote')
            inline(quote, line.slice(2))
            box.appendChild(quote)
        } else if (/^#{1,6}\s+/.test(line)) {
            const level = line.match(/^#+/)[0].length
            const title = h('h' + Math.min(6, level + 2), 'preview-title')
            inline(title, line.replace(/^#{1,6}\s+/, ''))
            box.appendChild(title)
        } else {
            const para = h('p')
            inline(para, line)
            box.appendChild(para)
        }
    }
    return box
}

/**
 * 给 textarea 挂上工具栏与快捷键，返回工具栏节点。
 *
 * @param {HTMLTextAreaElement} textarea
 */
export function attachEditorTools(textarea) {
    const tools = h('div', 'editor-tools')
    for (const tool of TOOLS) {
        const button = h('button', 'editor-tool', tool.label)
        button.type = 'button'
        button.addEventListener('click', () => applyTool(textarea, tool))
        tools.appendChild(button)
    }
    textarea.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return
        handleEnter(textarea, event)
    })
    return tools
}
