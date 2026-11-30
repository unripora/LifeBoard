import { useEffect, useRef, useState } from 'react'
import type { PluginChatMessageDto, PluginNodeDto } from '../bridge/types'

/**
 * 对话流渲染（M6）。
 *
 * 与 Compose 版 `RenderChat` 的分工一致：插件只给「谁说了什么」，气泡、对齐、
 * 分组、流式光标、处理过程折叠全部由宿主决定。分组规则：
 * 1. 角色变化必然断组；
 * 2. `turnId` 变化且新组回到 USER 时断组（新一轮问答）；
 * 3. SYSTEM 消息每条自成一组。
 */
export function NodeChat({ node }: { node: PluginNodeDto }) {
  const messages = node.messages ?? []
  const scrollRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    // 新消息进来贴底：聊天里用户最关心最新那条
    if (node.maxHeightDp && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight
    }
  }, [messages.length, node.maxHeightDp])

  if (messages.length === 0) {
    return <div className="lb-node-card lb-node-hint">{node.emptyHint ?? '暂无对话'}</div>
  }

  const groups = groupMessages(messages)

  return (
    <div
      ref={scrollRef}
      className={`lb-node-chat${node.maxHeightDp ? ' lb-node-chat-scroll' : ''}`}
      style={node.maxHeightDp ? { maxHeight: node.maxHeightDp } : undefined}
    >
      {groups.map((group, index) => {
        const name = nameOf(group.role, node)
        return (
          <div key={index} className={`lb-node-chat-group lb-chat-${group.role.toLowerCase()}`}>
            {name ? <div className="lb-node-hint">{name}</div> : null}
            {node.showTime !== false && group.timeLabel ? (
              <div className="lb-node-hint">{group.timeLabel}</div>
            ) : null}
            {group.messages.map((message, messageIndex) => (
              <ChatBubble
                key={message.id || `${index}-${messageIndex}`}
                message={message}
                role={group.role}
                presentation={node.detailPresentation}
              />
            ))}
          </div>
        )
      })}
    </div>
  )
}

function nameOf(role: string, node: PluginNodeDto): string {
  if (role === 'USER') return (node.selfName ?? '').trim()
  if (role === 'ASSISTANT') return (node.peerName ?? '').trim()
  return ''
}

function ChatBubble({
  message,
  role,
  presentation,
}: {
  message: PluginChatMessageDto
  role: string
  presentation?: string
}) {
  if (role === 'SYSTEM') {
    return (
      <div className="lb-chat-system">
        {message.text ? <div className="lb-node-hint">{message.text}</div> : null}
        <ProcessDetail message={message} presentation={presentation} />
      </div>
    )
  }
  return (
    <div className="lb-chat-bubble">
      <div className="lb-chat-bubble-text">
        <span>{message.text}</span>
        {message.pending ? <span className="lb-chat-cursor">▍</span> : null}
      </div>
      <ProcessDetail message={message} presentation={presentation} />
    </div>
  )
}

/** 处理过程：默认折叠；SHEET 模式用悬浮层，避免长记录把对话挤满 */
function ProcessDetail({
  message,
  presentation,
}: {
  message: PluginChatMessageDto
  presentation?: string
}) {
  const [open, setOpen] = useState(false)
  if (!message.detail) return null

  if (presentation === 'SHEET') {
    return (
      <>
        <button className="lb-node-trigger lb-chat-detail-toggle" onClick={() => setOpen(true)}>
          查看处理过程 ›
        </button>
        {open ? (
          <div className="lb-modal" role="dialog" aria-modal="true" onClick={() => setOpen(false)}>
            <div className="lb-modal-card" onClick={(event) => event.stopPropagation()}>
              <div className="lb-modal-head">
                <strong>处理过程</strong>
                <button className="lb-btn" onClick={() => setOpen(false)}>
                  关闭
                </button>
              </div>
              <div className="lb-node-hint lb-chat-detail">{message.detail}</div>
            </div>
          </div>
        ) : null}
      </>
    )
  }

  return (
    <div className="lb-chat-detail-block">
      <button className="lb-node-trigger lb-chat-detail-toggle" onClick={() => setOpen(!open)}>
        {open ? '收起处理过程 ▴' : '查看处理过程 ▾'}
      </button>
      {open ? <div className="lb-node-hint lb-chat-detail">{message.detail}</div> : null}
    </div>
  )
}

interface ChatGroup {
  role: string
  messages: PluginChatMessageDto[]
  timeLabel: string | null
}

/** 与 Compose `groupMessages` 同规则；纯函数便于直接单测 */
export function groupMessages(messages: PluginChatMessageDto[]): ChatGroup[] {
  if (messages.length === 0) return []
  const groups: ChatGroup[] = []
  let current: PluginChatMessageDto[] = []

  const flush = () => {
    if (current.length === 0) return
    groups.push({
      role: current[0].role,
      messages: current.slice(),
      timeLabel: current[0].timeLabel ?? null,
    })
    current = []
  }

  for (const message of messages) {
    const last = current[current.length - 1]
    const sameRole = last != null && last.role === message.role
    const turnChanged =
      last != null &&
      last.turnId !== '' &&
      message.turnId !== '' &&
      last.turnId !== message.turnId
    const startNewTurn = turnChanged && message.role === 'USER'

    if (current.length === 0) {
      current.push(message)
    } else if (!sameRole || startNewTurn || message.role === 'SYSTEM') {
      flush()
      current.push(message)
    } else {
      current.push(message)
    }
  }
  flush()
  return groups
}
