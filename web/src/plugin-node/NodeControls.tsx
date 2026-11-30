import { useState } from 'react'
import type { PluginNodeDto } from '../bridge/types'

/** 与 NodeView 一致的交互回传签名 */
export type NodeAction = (actionId: string, value?: string) => void

/**
 * 插件节点里的表单控件（M5b-E）。
 *
 * 从 `NodeView.tsx` 拆出来守住「单文件不超过 500 行」：这里只放需要本地状态的
 * 输入类节点，布局类节点仍留在 NodeView。提交语义与 Compose 版一致：
 * 输入框提交后由宿主清空，插件在下一次树里体现结果。
 */
export function InputNodeView({
  node,
  onAction,
  onSessionSubmit,
  busy,
}: {
  node: PluginNodeDto
  onAction: NodeAction
  onSessionSubmit: (key: string, text: string) => void
  busy: boolean
}) {
  const [text, setText] = useState('')
  const disabled = busy || node.enabled === false || (!node.actionId && !node.submitTo)
  const submit = () => {
    if (!text.trim()) return
    // submitTo 非空时投给会话源，不走 onAction（两者语义不同）
    if (node.submitTo) {
      onSessionSubmit(node.submitTo, text)
      setText('')
      return
    }
    if (!node.actionId) return
    onAction(node.actionId, text)
    setText('')
  }
  return (
    <div className="lb-node-input">
      {node.multiline === false ? (
        <input
          value={text}
          placeholder={node.placeholder ?? ''}
          disabled={disabled}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') submit()
          }}
        />
      ) : (
        <textarea
          value={text}
          placeholder={node.placeholder ?? ''}
          disabled={disabled}
          rows={3}
          onChange={(event) => setText(event.target.value)}
        />
      )}
      <button className="lb-btn lb-btn-primary" disabled={disabled || !text.trim()} onClick={submit}>
        {node.submitLabel ?? '提交'}
      </button>
    </div>
  )
}

/** 单选立即提交；多选（或带 submitLabel）用确认按钮一次性提交 JSON 数组 */
export function SelectNodeView({
  node,
  onAction,
  busy,
}: {
  node: PluginNodeDto
  onAction: NodeAction
  busy: boolean
}) {
  const options = node.options ?? []
  const [selected, setSelected] = useState<string[]>(node.selectedValues ?? [])
  const disabled = busy || node.enabled === false || !node.actionId
  const needsSubmit = node.multiple === true || Boolean(node.submitLabel)

  function submit(values: string[]) {
    if (!node.actionId) return
    onAction(node.actionId, node.multiple ? JSON.stringify(values) : values[0])
  }

  return (
    <div className="lb-node-select">
      {node.label ? <span className="lb-node-hint">{node.label}</span> : null}
      <select
        multiple={node.multiple === true}
        disabled={disabled}
        value={node.multiple ? selected : selected[0] ?? ''}
        onChange={(event) => {
          const values = Array.from(event.target.selectedOptions, (option) => option.value)
          setSelected(values)
          // 单选且不需要确认：选中即提交
          if (!needsSubmit) submit(values)
        }}
      >
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label || option.value}
          </option>
        ))}
      </select>
      {needsSubmit ? (
        <button
          className="lb-btn"
          disabled={disabled || selected.length === 0}
          onClick={() => submit(selected)}
        >
          {node.submitLabel || '提交'}
        </button>
      ) : null}
    </div>
  )
}

/** 滑块：拖动只改本地值，松手提交一次（与 Compose 的提交时机一致） */
export function SliderNodeView({
  node,
  onAction,
  busy,
}: {
  node: PluginNodeDto
  onAction: NodeAction
  busy: boolean
}) {
  const [value, setValue] = useState(node.value ?? 0)
  const disabled = busy || node.enabled === false || !node.actionId
  const commit = () => {
    if (node.actionId) onAction(node.actionId, String(value))
  }
  return (
    <div className="lb-node-slider">
      <span className="lb-node-hint">
        {node.label ?? ''} {value}
        {node.unit ?? ''}
      </span>
      <input
        type="range"
        min={node.min ?? 0}
        max={node.max ?? 1}
        step={node.step && node.step > 0 ? node.step : 'any'}
        value={value}
        disabled={disabled}
        onChange={(event) => setValue(Number(event.target.value))}
        onPointerUp={commit}
        onKeyUp={commit}
      />
    </div>
  )
}
