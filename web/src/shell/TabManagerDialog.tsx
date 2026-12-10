import { useEffect, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { DragHandle, SortableList } from '../components/SortableList'
import { IconRefView } from '../components/Icon'
import { TabIconPicker } from '../components/TabIconPicker'
import { useChrome } from '../store/chrome'
import { usePanels } from '../store/panels'
import { defaultTabIcon } from './defaultTabIcon'

/** 与 Kotlin 侧 `MAX_TAB_NAME_LENGTH` 保持一致 */
const MAX_TAB_NAME = 20

/**
 * 页签管理弹窗（M5a）。
 *
 * 增删改、显隐、排序都直接落到桥方法，写库后由 store 重新拉 `panel.list`；
 * 组件不维护一份本地页签副本，避免与宿主数据漂移。
 */
export function TabManagerDialog({ onClose }: { onClose: () => void }) {
  const data = usePanels((s) => s.data)
  const createTab = usePanels((s) => s.createTab)
  const renameTab = usePanels((s) => s.renameTab)
  const deleteTab = usePanels((s) => s.deleteTab)
  const moveTab = usePanels((s) => s.moveTab)
  const setTabEnabled = usePanels((s) => s.setTabEnabled)
  const navigate = useNavigate()
  const location = useLocation()

  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [confirmId, setConfirmId] = useState<string | null>(null)
  const [dragging, setDragging] = useState(false)
  const [pendingCreateIcon, setPendingCreateIcon] = useState<string | null>(null)
  const [picker, setPicker] = useState<{ tabId?: string; name: string } | null>(null)
  const tabIcons = useChrome((state) => state.tabIcons)
  const setTabIcon = useChrome((state) => state.setTabIcon)
  const loadChrome = useChrome((state) => state.load)

  useEffect(() => {
    void loadChrome()
  }, [loadChrome])

  const tabs = data?.tabs ?? []
  const trimmed = name.trim()
  const canCreate = trimmed.length > 0 && trimmed.length <= MAX_TAB_NAME && !busy

  async function run(action: () => Promise<unknown>) {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await action()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  async function handleCreate() {
    if (!canCreate) return
    await run(async () => {
      const tabId = await createTab(trimmed)
      if (pendingCreateIcon) setTabIcon(tabId, pendingCreateIcon)
      setPendingCreateIcon(null)
      setName('')
      onClose()
      // 新页签是空的，建完直接切过去，否则用户会以为没建成
      navigate(`/panel/${tabId}`)
    })
  }

  async function handleDelete(tabId: string) {
    await run(async () => {
      const ok = await deleteTab(tabId)
      if (!ok) {
        setError('内置页签不能删除，只能隐藏')
        return
      }
      setConfirmId(null)
      // 删的是当前页时立刻回面板，不等路由指向一个已不存在的页签
      if (location.pathname === `/panel/${tabId}`) navigate('/panel', { replace: true })
    })
  }

  return (
    <div
      className="lb-modal"
      role="dialog"
      aria-modal="true"
      aria-label="页签管理"
      // 拖拽松手可能落在遮罩上：此时不能当成「点了外面」而关窗
      onClick={() => {
        if (!dragging) onClose()
      }}
    >
      <div className="lb-modal-card" onClick={(event) => event.stopPropagation()}>
        <div className="lb-modal-head">
          <strong>页签管理</strong>
          <button className="lb-btn" onClick={onClose}>
            关闭
          </button>
        </div>

        <div className="lb-create-row">
          <button
            className="lb-btn lb-icon-btn"
            title="选择图标"
            aria-label="选择新页签图标"
            onClick={() => setPicker({ name: trimmed || '新页签' })}
          >
            {pendingCreateIcon ? <IconRefView value={pendingCreateIcon} size={16} /> : '图标'}
          </button>
          <input
            className="lb-input"
            value={name}
            maxLength={MAX_TAB_NAME}
            placeholder="新页签名称（最多 20 字）"
            onChange={(event) => setName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') void handleCreate()
            }}
          />
          <button
            className="lb-btn lb-btn-primary"
            disabled={!canCreate}
            onClick={() => void handleCreate()}
          >
            新建
          </button>
        </div>

        {error && <div className="lb-form-error">{error}</div>}

        <div className="lb-tabrows">
          <SortableList
            items={tabs.map((tab) => ({ id: tab.tabId, tab }))}
            disabled={busy}
            onDraggingChange={setDragging}
            onMove={(from, to) => void run(() => moveTab(tabs[from].tabId, to))}
            renderItem={({ tab }, handle) => (
              <div className="lb-tabrow">
                <DragHandle {...handle} label={`拖动「${tab.name}」`} />
                <button
                  className="lb-btn lb-icon-btn"
                  title="选择图标"
                  aria-label={`选择「${tab.name}」的图标`}
                  disabled={busy}
                  onClick={() => setPicker({ tabId: tab.tabId, name: tab.name })}
                >
                  {/* 与导航栏一致：内置页签先取默认图标，再看用户自定义图标 */}
                  {(tabIcons[tab.tabId] ?? defaultTabIcon(tab.route)) ? (
                    <IconRefView
                      value={tabIcons[tab.tabId] ?? defaultTabIcon(tab.route)}
                      size={16}
                    />
                  ) : (
                    tab.name.slice(0, 1)
                  )}
                </button>
                <input
                  className="lb-input lb-rename"
                  defaultValue={tab.name}
                  disabled={busy}
                  onBlur={(event) => {
                    const input = event.currentTarget
                    const next = input.value.trim()
                    if (next === tab.name) {
                      input.value = tab.name
                      return
                    }
                    if (!next || next.length > MAX_TAB_NAME) {
                      input.value = tab.name
                      setError('页签名不能为空且不超过 20 个字符')
                      return
                    }
                    void run(async () => {
                      const ok = await renameTab(tab.tabId, next)
                      if (!ok) {
                        input.value = tab.name
                        setError('改名失败')
                      }
                    })
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') event.currentTarget.blur()
                  }}
                />
                {tab.isBuiltin && <span className="lb-pill">内置</span>}
                <button
                  className="lb-btn"
                  disabled={busy}
                  onClick={() => void run(() => setTabEnabled(tab.tabId, !tab.enabled))}
                >
                  {tab.enabled ? '显示中' : '已隐藏'}
                </button>
                {!tab.isBuiltin &&
                  (confirmId === tab.tabId ? (
                    <button
                      className="lb-btn lb-btn-danger"
                      disabled={busy}
                      onClick={() => void handleDelete(tab.tabId)}
                    >
                      确认删除
                    </button>
                  ) : (
                    <button
                      className="lb-btn"
                      disabled={busy}
                      onClick={() => setConfirmId(tab.tabId)}
                    >
                      删除
                    </button>
                  ))}
              </div>
            )}
          />
          {tabs.length === 0 && <div className="lb-empty">还没有页签</div>}
        </div>

        <div className="lb-modal-hint">隐藏的页签不出现在导航里；内置页签只能隐藏，不能删除。</div>

        {picker && (
          <TabIconPicker
            title={picker.tabId ? `页签「${picker.name}」` : `新页签「${picker.name}」`}
            value={picker.tabId ? tabIcons[picker.tabId] ?? null : pendingCreateIcon}
            onChange={(icon) => {
              if (picker.tabId) setTabIcon(picker.tabId, icon)
              else setPendingCreateIcon(icon)
            }}
            onClose={() => setPicker(null)}
          />
        )}
      </div>
    </div>
  )
}
