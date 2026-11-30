import { useState } from 'react'
import type { PluginNodeDto, PluginQuestionItemDto } from '../bridge/types'

type NodeAction = (actionId: string, value?: string) => void

/**
 * 一组需要用户回答的问题（M6）。
 *
 * 整张卡只有一个提交按钮：一个工具调用可能一次问多道题，协议要求一次提交
 * 覆盖全部题。选区在本地按题目 id 积累，点提交时统一回传：
 *
 * `{"callId":"...","answers":[{"id":"q1","selected":["Yes"],"custom":"..."}]}`
 *
 * `selected` 是选项 label 原文；`custom` 只在用户真的填了文字时出现。
 */
export function NodeQuestion({
  node,
  onAction,
  busy,
}: {
  node: PluginNodeDto
  onAction: NodeAction
  busy: boolean
}) {
  const questions = node.questions ?? []
  const [selected, setSelected] = useState<Record<string, string[]>>({})
  const [custom, setCustom] = useState<Record<string, string>>({})
  const enabled = !busy && Boolean(node.actionId)

  if (questions.length === 0) return null

  const complete = questions.every((question) => {
    const picked = selected[question.id] ?? []
    const typed = (custom[question.id] ?? '').trim()
    return picked.length > 0 || typed.length > 0
  })

  const submit = () => {
    if (!node.actionId) return
    const answers = questions.map((question) => {
      const entry: { id: string; selected: string[]; custom?: string } = {
        id: question.id,
        selected: selected[question.id] ?? [],
      }
      const typed = (custom[question.id] ?? '').trim()
      if (typed) entry.custom = typed
      return entry
    })
    onAction(node.actionId, JSON.stringify({ callId: node.callId ?? '', answers }))
  }

  const toggle = (question: PluginQuestionItemDto, label: string) => {
    setSelected((current) => {
      const picked = current[question.id] ?? []
      if (question.multiSelect) {
        return {
          ...current,
          [question.id]: picked.includes(label)
            ? picked.filter((item) => item !== label)
            : [...picked, label],
        }
      }
      return { ...current, [question.id]: picked.length === 1 && picked[0] === label ? [] : [label] }
    })
  }

  return (
    <div className="lb-node-card lb-node-question">
      <div className="lb-node-text-title">{node.title || '需要你确认'}</div>
      {questions.map((question) => (
        <div key={question.id} className="lb-node-question-block">
          {question.header ? <div className="lb-node-hint">{question.header}</div> : null}
          <div className="lb-node-body">{question.question}</div>
          {question.detail ? <div className="lb-node-hint">{question.detail}</div> : null}
          {question.options.map((option) => {
            const checked = (selected[question.id] ?? []).includes(option.label)
            return (
              <div
                key={option.label}
                className={`lb-node-picker-row${checked ? ' lb-node-picker-row-active' : ''}${
                  enabled ? ' lb-node-clickable' : ''
                }`}
                onClick={enabled ? () => toggle(question, option.label) : undefined}
              >
                <span className="lb-node-hint">
                  {checked ? '●' : question.multiSelect ? '○' : ''}
                </span>
                <div className="lb-node-picker-main">
                  <span>{option.label}</span>
                  {option.description ? (
                    <span className="lb-node-hint">{option.description}</span>
                  ) : null}
                </div>
              </div>
            )
          })}
          {question.allowCustom ? (
            <input
              className="lb-node-question-custom"
              value={custom[question.id] ?? ''}
              disabled={!enabled}
              placeholder="其他（不在以上选项里时填写）"
              onChange={(event) =>
                setCustom((current) => ({ ...current, [question.id]: event.target.value }))
              }
            />
          ) : null}
        </div>
      ))}
      {!complete ? (
        <div className="lb-node-hint">请为每道题选择一项，或填写「其他」。</div>
      ) : null}
      <button className="lb-btn lb-btn-primary" disabled={!enabled || !complete} onClick={submit}>
        {node.submitLabel || '提交'}
      </button>
    </div>
  )
}
