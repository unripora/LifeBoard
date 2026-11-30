import { useState } from 'react'
import type { PluginNodeDto, PluginPickerCandidateDto } from '../bridge/types'

type NodeAction = (actionId: string, value?: string) => void

/**
 * 清单选择器（M6）。
 *
 * - MODAL：一个按钮 + 当前选中摘要，点击弹出遮罩层；候选多时用。
 * - INLINE：候选直接铺在页面上，点一行即选中；候选少时用。
 *
 * 回传格式与 `select` 一致：单选 `candidate.id`，多选 `JSON.stringify(ids)`。
 * 选中态以插件回传的 `selectedIds` 为准，本地只在弹层打开期间记草稿。
 */
export function NodePicker({
  node,
  onAction,
  busy,
}: {
  node: PluginNodeDto
  onAction: NodeAction
  busy: boolean
}) {
  const candidates = node.candidates ?? []
  const enabled = !busy && Boolean(node.actionId)
  const selectedIds = node.selectedIds ?? []
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState<string[]>([])

  const commit = (ids: string[]) => {
    if (!node.actionId || ids.length === 0) return
    onAction(node.actionId, node.multiple ? JSON.stringify(ids) : ids[0])
  }

  if (node.mode === 'INLINE') {
    return (
      <div className="lb-node-card lb-node-picker">
        {node.title ? <div className="lb-node-hint">{node.title}</div> : null}
        {candidates.length === 0 ? (
          <div className="lb-node-hint">{node.emptyHint ?? '暂无可选项'}</div>
        ) : (
          <div className="lb-node-picker-list">
            {candidates.map((candidate) => (
              <PickerRow
                key={candidate.id}
                candidate={candidate}
                selected={selectedIds.includes(candidate.id)}
                multiple={node.multiple === true}
                enabled={enabled && !candidate.disabled}
                onClick={() => {
                  if (node.multiple) {
                    const next = selectedIds.includes(candidate.id)
                      ? selectedIds.filter((id) => id !== candidate.id)
                      : [...selectedIds, candidate.id]
                    commit(next)
                  } else {
                    commit([candidate.id])
                  }
                }}
              />
            ))}
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="lb-node-card lb-node-picker">
      {node.title ? <div className="lb-node-hint">{node.title}</div> : null}
      {candidates.length === 0 ? (
        <div className="lb-node-hint">{node.emptyHint ?? '暂无可选项'}</div>
      ) : (
        <>
          <div className="lb-node-body">{selectionSummary(selectedIds, candidates, node.multiple === true)}</div>
          <button
            className="lb-btn lb-btn-primary"
            disabled={!enabled}
            onClick={() => {
              setDraft(selectedIds)
              setOpen(true)
            }}
          >
            {selectedIds.length === 0 ? '选择' : '更换'}
          </button>
        </>
      )}
      {open ? (
        <div className="lb-modal" role="dialog" aria-modal="true" onClick={() => setOpen(false)}>
          <div className="lb-modal-card" onClick={(event) => event.stopPropagation()}>
            <div className="lb-modal-head">
              <strong>{node.title || '请选择'}</strong>
              <button className="lb-btn" onClick={() => setOpen(false)}>
                取消
              </button>
            </div>
            <div className="lb-node-picker-list lb-node-picker-scroll">
              {candidates.map((candidate) => (
                <PickerRow
                  key={candidate.id}
                  candidate={candidate}
                  selected={draft.includes(candidate.id)}
                  multiple={node.multiple === true}
                  enabled={!candidate.disabled}
                  onClick={() => {
                    if (node.multiple) {
                      setDraft((current) =>
                        current.includes(candidate.id)
                          ? current.filter((id) => id !== candidate.id)
                          : [...current, candidate.id],
                      )
                    } else {
                      // 单选：点即生效并关闭
                      setOpen(false)
                      commit([candidate.id])
                    }
                  }}
                />
              ))}
            </div>
            {node.multiple ? (
              <button
                className="lb-btn lb-btn-primary"
                disabled={draft.length === 0}
                onClick={() => {
                  setOpen(false)
                  commit(draft)
                }}
              >
                {node.submitLabel || '确定'}
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  )
}

function PickerRow({
  candidate,
  selected,
  multiple,
  enabled,
  onClick,
}: {
  candidate: PluginPickerCandidateDto
  selected: boolean
  multiple: boolean
  enabled: boolean
  onClick: () => void
}) {
  const tone = candidate.tone === 'ERROR' ? 'lb-tone-error' : candidate.tone === 'WARN' ? 'lb-tone-warn' : ''
  return (
    <div
      className={`lb-node-picker-row${selected ? ' lb-node-picker-row-active' : ''}${
        enabled ? ' lb-node-clickable' : ' lb-node-picker-row-disabled'
      }`}
      onClick={enabled ? onClick : undefined}
    >
      <span className="lb-node-hint">{selected ? '●' : multiple ? '○' : ''}</span>
      <div className="lb-node-picker-main">
        <span className={tone}>{candidate.label}</span>
        {candidate.detail ? <span className="lb-node-hint">{candidate.detail}</span> : null}
      </div>
    </div>
  )
}

function selectionSummary(
  selectedIds: string[],
  candidates: PluginPickerCandidateDto[],
  multiple: boolean,
): string {
  if (selectedIds.length === 0) return '尚未选择'
  const labels = selectedIds.map(
    (id) => candidates.find((candidate) => candidate.id === id)?.label ?? id,
  )
  return multiple ? labels.join('、') : labels[0]
}
