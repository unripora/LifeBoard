import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { PageTitle } from '../components/Card'
import { PluginLoginDialog } from '../components/PluginLoginDialog'
import { DragHandle, SortableList } from '../components/SortableList'
import { PluginNetworkBlock } from '../components/settings/PluginNetworkBlock'
import { PluginSections } from '../plugin-node/PluginSections'
import { PluginFrame } from '../plugin-iframe/PluginFrame'
import { bridge } from '../bridge'
import type { PluginNodeDto, SkinAuthRecordDto } from '../bridge/types'
import { disambiguateInstanceLabels } from '../instanceLabels'
import { usePluginDetail, type RawRangeKey } from '../store/pluginDetail'
import { usePlugins } from '../store/plugins'
import { pluginWebKey, usePluginWeb } from '../store/pluginWeb'
import { readSurfaceAuth, writeSurfaceAuth, useSurface } from '../store/surface'

/** 树上是否有宿主托管值（会话消息/状态/输入开关）：有就需要轮询等快照 */
function nodeHasBindings(node: PluginNodeDto | null | undefined): boolean {
  if (!node) return false
  if (node.bound || node.enabledBound || node.itemsBound) return true
  if (node.type === 'chat') return true
  if (node.children?.some(nodeHasBindings)) return true
  if (node.fallback?.some(nodeHasBindings)) return true
  if (node.items?.some((row) => row.some(nodeHasBindings))) return true
  return false
}

const RANGE_LABELS: { key: RawRangeKey; label: string }[] = [
  { key: 'TODAY', label: '今天' },
  { key: 'YESTERDAY', label: '昨天' },
  { key: 'LAST7', label: '近 7 天' },
  { key: 'LAST30', label: '近 30 天' },
  { key: 'ALL', label: '全部' },
  { key: 'CUSTOM', label: '自定义' },
]

const PREVIEW_COUNT = 3

/** 详情页四块：顺序设置（S2）只作用于这一串 */
const BLOCKS = ['info', 'allData', 'plugin', 'actions'] as const
type BlockId = (typeof BLOCKS)[number]

const BLOCK_LABELS: Record<BlockId, string> = {
  info: '插件信息',
  allData: '全部数据',
  plugin: '插件自定义',
  actions: '操作',
}

/**
 * 把保存的顺序规整成完整的四块：
 * 去掉未知与重复项，缺的块按默认顺序补在后面。
 * 插件升级新增块时不会因为旧偏好而整块消失。
 */
function normalizeOrder(saved: string[]): BlockId[] {
  const valid = saved.filter((id): id is BlockId =>
    (BLOCKS as readonly string[]).includes(id),
  )
  const result = [...new Set(valid)]
  for (const block of BLOCKS) {
    if (!result.includes(block)) result.push(block)
  }
  return result
}

/**
 * 插件详情页（M5c-2，S2 补区块顺序）。
 *
 * 四块与 Compose 版同序：插件信息（默认折叠）、全部数据（默认折叠）、
 * 插件自定义、操作。信息与全部数据默认收起，是因为它们主要是排障时才看；
 * 用户日常打开详情页想看的是插件自己画的卡片。
 *
 * 右上角「⚙ 顺序」可切换默认 / 自定义；自定义时用 ↑↓ 调整四块先后，
 * 偏好按插件存到宿主设置里，重启后保持。
 */
export function PluginDetailPage() {
  const { pluginId = '' } = useParams<{ pluginId: string }>()
  const navigate = useNavigate()
  // 账号实例放在查询串里：刷新、通知跳转、从外部打开都能直达同一个账号
  const [searchParams, setSearchParams] = useSearchParams()
  const instanceParam = searchParams.get('instance') ?? ''
  const currentPluginId = useRef(pluginId)
  currentPluginId.current = pluginId
  const orderSaveSeq = useRef(0)

  const storePluginId = usePluginDetail((s) => s.pluginId)
  const storeInstanceId = usePluginDetail((s) => s.instanceId)
  const instances = usePluginDetail((s) => s.instances)
  const info = usePluginDetail((s) => s.info)
  const root = usePluginDetail((s) => s.root)
  const raw = usePluginDetail((s) => s.raw)
  const loading = usePluginDetail((s) => s.loading)
  const rawLoading = usePluginDetail((s) => s.rawLoading)
  const busy = usePluginDetail((s) => s.busy)
  const missing = usePluginDetail((s) => s.missing)
  const detailError = usePluginDetail((s) => s.error)
  const message = usePluginDetail((s) => s.message)
  const range = usePluginDetail((s) => s.range)
  const customFrom = usePluginDetail((s) => s.customFrom)
  const customTo = usePluginDetail((s) => s.customTo)

  // M7：详情页的「插件自定义」同样优先用插件自己的网页（按实例隔离）
  const pageKey = pluginWebKey(pluginId, storeInstanceId, 'view')
  const page = usePluginWeb((s) => s.pages[pageKey])
  const pageChecked = usePluginWeb((s) => s.checked[pageKey])
  const loadPage = usePluginWeb((s) => s.load)
  // 缓存失效（启停/覆盖安装等）后 checked 回到 false，随之重新拉取
  useEffect(() => {
    if (!pageChecked) void loadPage(pluginId, storeInstanceId)
  }, [pluginId, storeInstanceId, pageChecked, loadPage])

  const load = usePluginDetail((s) => s.load)
  const refresh = usePluginDetail((s) => s.refresh)
  const selectRange = usePluginDetail((s) => s.selectRange)
  const runAction = usePluginDetail((s) => s.runAction)
  const runSessionSubmit = usePluginDetail((s) => s.runSessionSubmit)
  const revoke = usePluginDetail((s) => s.revoke)
  const clearData = usePluginDetail((s) => s.clearData)
  const uninstall = usePluginDetail((s) => s.uninstall)
  const createInstance = usePluginDetail((s) => s.createInstance)
  const renameInstance = usePluginDetail((s) => s.renameInstance)
  const deleteInstance = usePluginDetail((s) => s.deleteInstance)
  const consumeMessage = usePluginDetail((s) => s.consumeMessage)
  const startLogin = usePlugins((s) => s.startLogin)
  const loginUi = usePlugins((s) => s.login)

  const [confirmUninstall, setConfirmUninstall] = useState(false)
  const [confirmClear, setConfirmClear] = useState(false)
  const [confirmDeleteInstance, setConfirmDeleteInstance] = useState(false)
  const [renameOpen, setRenameOpen] = useState(false)
  const [renameValue, setRenameValue] = useState('')
  const [instanceBusy, setInstanceBusy] = useState(false)
  const [orderOpen, setOrderOpen] = useState(false)
  const [orderMode, setOrderMode] = useState<'default' | 'custom'>('default')
  const [order, setOrder] = useState<BlockId[]>([...BLOCKS])
  const [orderError, setOrderError] = useState<string | null>(null)
  const [orderDragging, setOrderDragging] = useState(false)
  // 沉浸式权限：首次进入由确认面板授予，这里只展示状态并允许撤销
  const [surfaceAuth, setSurfaceAuth] = useState(false)
  // 皮肤授权（M5）：按具体站点记忆，可在这里整体撤销
  const [skinRecords, setSkinRecords] = useState<SkinAuthRecordDto[]>([])

  useEffect(() => {
    if (!pluginId) {
      setSurfaceAuth(false)
      return
    }
    let cancelled = false
    void readSurfaceAuth(pluginId).then((granted) => {
      if (!cancelled) setSurfaceAuth(granted)
    })
    return () => {
      cancelled = true
    }
  }, [pluginId])

  useEffect(() => {
    if (!pluginId) {
      setSkinRecords([])
      return
    }
    let cancelled = false
    void bridge
      .call('surface.skin.auth.list', { pluginId })
      .then((res) => {
        if (!cancelled) setSkinRecords(res.records)
      })
      .catch(() => {
        // 老宿主没有该能力：按未授权展示，不影响详情页其余内容
        if (!cancelled) setSkinRecords([])
      })
    return () => {
      cancelled = true
    }
  }, [pluginId])

  useEffect(() => {
    orderSaveSeq.current += 1
    setOrderMode('default')
    setOrder([...BLOCKS])
    setOrderError(null)
  }, [pluginId])

  useEffect(() => {
    if (pluginId) void load(pluginId, instanceParam)
  }, [pluginId, instanceParam, load])

  // 登录弹窗收起时静默重拉一次：登录成功后健康度、节点树与登录态都会变
  const loginWasOpen = useRef(false)
  useEffect(() => {
    if (loginWasOpen.current && !loginUi) void refresh(pluginId)
    loginWasOpen.current = !!loginUi
  }, [loginUi, pluginId, refresh])

  // 会话内容是宿主推过来的快照：页面有绑定节点时静默轮询，
  // 否则用户会停在「已连接但永远没有消息」的状态
  const hasBindings = useMemo(() => nodeHasBindings(root), [root])
  useEffect(() => {
    if (!pluginId || !hasBindings) return
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refresh(pluginId)
    }, 1500)
    return () => window.clearInterval(timer)
  }, [pluginId, hasBindings, refresh])

  // 区块顺序偏好（S2）：读不到就用默认顺序，不影响详情页其余内容
  useEffect(() => {
    if (!pluginId) return
    let cancelled = false
    void bridge
      .call('plugin.detail.order.get', { pluginId })
      .then((res) => {
        if (cancelled) return
        setOrderMode(res.mode === 'custom' ? 'custom' : 'default')
        setOrder(normalizeOrder(res.order))
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [pluginId])

  useEffect(() => {
    if (!message) return
    const timer = window.setTimeout(consumeMessage, 4000)
    return () => window.clearTimeout(timer)
  }, [message, consumeMessage])

  /** 保存顺序：先乐观更新；失败时回滚并提示，避免展示未落库的偏好 */
  async function saveOrder(mode: 'default' | 'custom', next: BlockId[]) {
    const previousMode = orderMode
    const previousOrder = order
    const requestSeq = ++orderSaveSeq.current
    const targetPluginId = pluginId
    setOrderError(null)
    setOrderMode(mode)
    setOrder(next)
    try {
      await bridge.call('plugin.detail.order.set', {
        pluginId: targetPluginId,
        mode,
        order: next.join(','),
      })
    } catch (error) {
      if (
        requestSeq === orderSaveSeq.current &&
        currentPluginId.current === targetPluginId
      ) {
        setOrderMode(previousMode)
        setOrder(previousOrder)
        setOrderError(`保存区块顺序失败：${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  /** 拖拽结束：按目标下标重排并保存，写库失败不回滚（下次进入读真实顺序） */
  function moveBlockTo(from: number, to: number) {
    if (from === to) return
    const next = [...order]
    const [item] = next.splice(from, 1)
    next.splice(to, 0, item)
    void saveOrder('custom', next)
  }

  /** 切账号只改查询串；详情数据由下面的 load effect 跟着重拉 */
  function switchInstance(next: string) {
    const params = new URLSearchParams()
    if (next) params.set('instance', next)
    setSearchParams(params)
  }

  /** 添加账号：建实例后直接进入该实例的登录流程 */
  async function addAccount() {
    if (!info || instanceBusy) return
    setInstanceBusy(true)
    try {
      const created = await createInstance(pluginId)
      if (!created) return
      switchInstance(created)
      await startLogin(info, created)
    } finally {
      setInstanceBusy(false)
    }
  }

  async function saveRename() {
    const label = renameValue.trim()
    if (!label || instanceBusy) return
    setInstanceBusy(true)
    try {
      if (await renameInstance(pluginId, storeInstanceId, label)) setRenameOpen(false)
    } finally {
      setInstanceBusy(false)
    }
  }

  /** 删除非默认账号：只停用该账号的采集，历史数据保留 */
  async function removeInstance() {
    if (!storeInstanceId || instanceBusy) return
    setInstanceBusy(true)
    try {
      const ok = await deleteInstance(pluginId, storeInstanceId)
      setConfirmDeleteInstance(false)
      if (ok && currentPluginId.current === pluginId) switchInstance('')
    } finally {
      setInstanceBusy(false)
    }
  }

  // 宿主不支持实例时兜底成单个默认账号，界面不至于空掉
  const instanceOptions = instances.length
    ? instances
    : [{ instanceId: '', label: '默认账号' }]
  const rawLabels = instanceOptions.map((item) => item.label || '默认账号')
  const instanceLabels = disambiguateInstanceLabels(rawLabels)
  const currentIndex = instanceOptions.findIndex((item) => item.instanceId === storeInstanceId)
  /** 展示用（重名带序号）；改名输入框仍用原始名，避免把序号写进库 */
  const currentLabel = currentIndex >= 0 ? instanceLabels[currentIndex] : ''
  const currentRawLabel = currentIndex >= 0 ? rawLabels[currentIndex] : ''

  // store 还停在上一个插件/账号（切换后 effect 尚未跑）时也按加载中处理，避免串显
  if (loading || storePluginId !== pluginId || storeInstanceId !== instanceParam) {
    return <div className="lb-hint">正在读取插件详情…</div>
  }

  // 首次读取就失败（没有任何旧数据可显示）：给错误与重试，不误判为「已卸载」
  if (!missing && !info && detailError) {
    return (
      <div>
        <PageTitle>插件详情</PageTitle>
        <div className="lb-form-error">{detailError}</div>
        <button className="lb-btn" onClick={() => void load(pluginId, instanceParam)}>
          重试
        </button>{' '}
        <Link className="lb-btn" to="/plugins">
          返回插件列表
        </Link>
      </div>
    )
  }

  if (missing || !info) {
    return (
      <div>
        <PageTitle>插件详情</PageTitle>
        <div className="lb-hint">这个插件已不在插件列表里，可能已被卸载。</div>
        <Link className="lb-btn" to="/plugins">
          返回插件列表
        </Link>
      </div>
    )
  }

  return (
    <div>
      <div className="lb-detail-head">
        <Link className="lb-btn lb-btn-ghost" to="/plugins">
          ← 返回
        </Link>
        <PageTitle>
          {info.displayName}
          {currentLabel ? `·${currentLabel}` : ''}
        </PageTitle>
        <button
          className="lb-btn lb-btn-ghost"
          onClick={() => setOrderOpen((open) => !open)}
          aria-expanded={orderOpen}
        >
          ⚙ 顺序
        </button>
      </div>

      <div className="lb-block">
        <div className="lb-block-title">账号</div>
        <div className="lb-hint">
          每个账号独立登录、独立采集与展示，数据不会跨账号合并。
        </div>
        <div className="lb-range-chips" style={{ marginTop: 8 }}>
          {instanceOptions.map((item, index) => (
            <button
              key={item.instanceId || 'default'}
              className={`lb-chip${storeInstanceId === item.instanceId ? ' lb-chip-active' : ''}`}
              onClick={() => switchInstance(item.instanceId)}
            >
              {instanceLabels[index]}
            </button>
          ))}
          <button className="lb-chip" disabled={instanceBusy} onClick={() => void addAccount()}>
            ＋ 添加账号
          </button>
        </div>
        <div className="lb-detail-actions" style={{ marginTop: 8 }}>
          <button
            className="lb-btn lb-btn-ghost"
            disabled={instanceBusy}
            onClick={() => {
              setRenameValue(currentRawLabel)
              setRenameOpen(true)
            }}
          >
            改名
          </button>
          {storeInstanceId && (
            <button
              className="lb-btn lb-btn-danger"
              disabled={instanceBusy}
              onClick={() => setConfirmDeleteInstance(true)}
            >
              删除账号
            </button>
          )}
        </div>
        {renameOpen && (
          <div className="lb-range-custom" style={{ marginTop: 8 }}>
            <label>
              <span>账号名</span>
              <input
                type="text"
                value={renameValue}
                disabled={instanceBusy}
                onChange={(event) => setRenameValue(event.target.value)}
              />
            </label>
            <button className="lb-btn lb-btn-primary" disabled={instanceBusy} onClick={() => void saveRename()}>
              保存
            </button>
            <button className="lb-btn" disabled={instanceBusy} onClick={() => setRenameOpen(false)}>
              取消
            </button>
          </div>
        )}
      </div>

      {message && (
        <div className="lb-toast" role="status">
          <span>{message}</span>
          <button className="lb-btn lb-btn-ghost" onClick={consumeMessage}>
            知道了
          </button>
        </div>
      )}

      {orderOpen && (
        <div className="lb-block">
          <div className="lb-block-title">区块顺序</div>
          <div className="lb-hint">
            默认按插件的自然顺序；自定义可调整插件信息、全部数据、插件自定义与操作的先后。
          </div>
          {orderError && <div className="lb-form-error" role="alert">{orderError}</div>}
          <div className="lb-range-chips" style={{ marginTop: 8 }}>
            <button
              className={`lb-chip${orderMode === 'default' ? ' lb-chip-active' : ''}`}
              onClick={() => void saveOrder('default', [...BLOCKS])}
            >
              默认
            </button>
            <button
              className={`lb-chip${orderMode === 'custom' ? ' lb-chip-active' : ''}`}
              onClick={() => void saveOrder('custom', order)}
            >
              自定义
            </button>
          </div>
          {orderMode === 'custom' && (
            <div style={{ marginTop: 8 }}>
              <SortableList
                items={order.map((block) => ({ id: block, block }))}
                onMove={moveBlockTo}
                onDraggingChange={setOrderDragging}
                renderItem={({ block }, handle) => (
                  <div className="lb-order-row">
                    <DragHandle {...handle} label={`拖动「${BLOCK_LABELS[block]}」`} />
                    <span>{BLOCK_LABELS[block]}</span>
                  </div>
                )}
              />
              {orderDragging && <div className="lb-card-muted">松手即保存新顺序</div>}
            </div>
          )}
        </div>
      )}

      {order.map((block) => {
        if (block === 'info') {
          return (
            <details className="lb-block" key="info">
              <summary>插件信息</summary>
              <div className="lb-kv">
                <div>
                  <span>状态</span>
                  <span>{info.trusted ? '已启用' : '已停止使用'}</span>
                </div>
                <div>
                  <span>健康度</span>
                  <span>
                    {info.healthy === true
                      ? '正常'
                      : info.healthy === false
                        ? info.healthMessage || '异常'
                        : '尚未采集'}
                  </span>
                </div>
                <div>
                  <span>包名</span>
                  <span className="lb-mono">{info.packageName}</span>
                </div>
                <div>
                  <span>版本</span>
                  <span>v{info.versionName}</span>
                </div>
                <div>
                  <span>指标数</span>
                  <span>{info.metricCount}</span>
                </div>
                {info.needsLogin && (
                  <div>
                    <span>登录态</span>
                    <span>{info.loginText || (info.authStateUnknown ? '待确认' : '未登录')}</span>
                  </div>
                )}
                <div>
                  <span>签名</span>
                  <span className="lb-mono lb-signature">
                    {info.signatureHashes.join(' ') || '无签名'}
                  </span>
                </div>
              </div>
            </details>
          )
        }

        if (block === 'allData') {
          return (
            <details className="lb-block" key="allData">
              <summary>全部数据</summary>
              <div className="lb-range-chips">
                {RANGE_LABELS.map((item) => (
                  <button
                    key={item.key}
                    className={`lb-chip${range === item.key ? ' lb-chip-active' : ''}`}
                    onClick={() => void selectRange(item.key)}
                  >
                    {item.label}
                  </button>
                ))}
              </div>

              {range === 'CUSTOM' && (
                <div className="lb-range-custom">
                  <label>
                    <span>从</span>
                    <input
                      type="date"
                      value={customFrom}
                      onChange={(event) =>
                        void selectRange('CUSTOM', event.target.value, customTo)
                      }
                    />
                  </label>
                  <label>
                    <span>到</span>
                    <input
                      type="date"
                      value={customTo}
                      onChange={(event) =>
                        void selectRange('CUSTOM', customFrom, event.target.value)
                      }
                    />
                  </label>
                </div>
              )}

              {rawLoading ? (
                <div className="lb-hint">正在读取原始数据…</div>
              ) : !raw || raw.groups.length === 0 ? (
                <div className="lb-hint">这个时间段没有数据。</div>
              ) : (
                raw.groups.map((group) => (
                  <RawGroupView
                    key={group.metricKey}
                    displayName={group.displayName}
                    unit={group.unit}
                    records={group.records}
                  />
                ))
              )}
            </details>
          )
        }

        if (block === 'plugin') {
          // 插件自带网页时整页交给它自己画；只有节点树形态才由宿主分节
          const hasPage = page?.available === true
          return (
            <div key="plugin" className={hasPage ? 'lb-block' : 'lb-plugin-group'}>
              <div className="lb-block-title">插件自定义</div>
              {info.trusted ? (
                hasPage ? (
                  page?.external ? (
                    // 外部网页是另一套完整应用，详情页这一块放不下，只给入口
                    <div className="lb-hint">
                      这个插件使用外部网页入口（{page.external}），需要在沉浸式页面里打开。
                      <button
                        type="button"
                        className="lb-btn"
                        onClick={() => {
                          void (async () => {
                            try {
                              await bridge.call('surface.enter', {
                                pluginId,
                                instanceId: storeInstanceId,
                              })
                            } catch {
                              return
                            }
                            await useSurface.getState().enter(pluginId, {
                              instanceId: storeInstanceId,
                            })
                          })()
                        }}
                      >
                        在沉浸页打开
                      </button>
                    </div>
                  ) : (
                    <PluginFrame
                      pluginId={pluginId}
                      instanceId={storeInstanceId}
                      title={page?.entry ?? undefined}
                    />
                  )
                ) : root ? (
                  <PluginSections
                    pluginId={pluginId}
                    instanceId={storeInstanceId}
                    root={root}
                    busy={busy}
                    onAction={(actionId, value) => void runAction(pluginId, actionId, value)}
                    onSessionSubmit={(key, text) => void runSessionSubmit(pluginId, key, text)}
                  />
                ) : (
                  <div className="lb-hint">插件还没有声明任何展示内容。</div>
                )
              ) : (
                <div className="lb-hint">插件已停止使用，重新启用后才会加载它的内容。</div>
              )}
            </div>
          )
        }

        // 网络与代理（M7b）跟随「操作」块：它属于排障信息，不单独参与排序
        return (
          <div key="actions">
            <PluginNetworkBlock pluginId={pluginId} />
            <div className="lb-block">
              <div className="lb-block-title">操作</div>
              <div className="lb-detail-actions">
                <button className="lb-btn" disabled={!info.trusted} onClick={() => void revoke(pluginId)}>
                  停止使用
                </button>
                <button
                  className="lb-btn"
                  disabled={!surfaceAuth}
                  title={
                    surfaceAuth
                      ? '撤销后，下次进入沉浸式页面会重新询问'
                      : '尚未授予沉浸式权限'
                  }
                  onClick={() => {
                    void writeSurfaceAuth(pluginId, false).then(() => setSurfaceAuth(false))
                  }}
                >
                  撤销沉浸式权限
                </button>
                <button
                  className="lb-btn"
                  disabled={skinRecords.length === 0}
                  title={
                    skinRecords.length
                      ? `已授权站点：\n${skinRecords.map((item) => item.origin).join('\n')}`
                      : '尚未授予皮肤权限'
                  }
                  onClick={() => {
                    void bridge
                      .call('surface.skin.auth.revoke', { pluginId })
                      .then(() => setSkinRecords([]))
                      .catch(() => undefined)
                  }}
                >
                  撤销皮肤权限
                  {skinRecords.length ? `（${skinRecords.length} 个站点）` : ''}
                </button>
                <button className="lb-btn" onClick={() => setConfirmClear(true)}>
                  清除数据
                </button>
                <button className="lb-btn lb-btn-danger" onClick={() => setConfirmUninstall(true)}>
                  卸载
                </button>
              </div>
            </div>
          </div>
        )
      })}

      {confirmClear && (
        <div
          className="lb-modal"
          role="dialog"
          aria-modal="true"
          onClick={() => setConfirmClear(false)}
        >
          <div className="lb-modal-card" onClick={(event) => event.stopPropagation()}>
            <div className="lb-modal-head">
              <strong>清除 {info.displayName} 的数据</strong>
            </div>
            <div className="lb-hint">
              采集数据、私有目录与登录凭据都会删除，插件包与信任关系保留。此操作不可撤销。
            </div>
            <div className="lb-modal-actions">
              <button className="lb-btn" onClick={() => setConfirmClear(false)}>
                取消
              </button>
              <button
                className="lb-btn lb-btn-danger"
                onClick={() => {
                  setConfirmClear(false)
                  void clearData(pluginId)
                }}
              >
                清除数据
              </button>
            </div>
          </div>
        </div>
      )}

      {confirmUninstall && (
        <div
          className="lb-modal"
          role="dialog"
          aria-modal="true"
          onClick={() => setConfirmUninstall(false)}
        >
          <div className="lb-modal-card" onClick={(event) => event.stopPropagation()}>
            <div className="lb-modal-head">
              <strong>卸载 {info.displayName}</strong>
            </div>
            <div className="lb-hint">
              「仅卸载」会保留插件数据与登录凭据，重新安装后可继续使用；
              「卸载并清除数据」会一并删除这些记录。
            </div>
            <div className="lb-modal-actions">
              <button className="lb-btn" onClick={() => setConfirmUninstall(false)}>
                取消
              </button>
              <button
                className="lb-btn"
                onClick={() => {
                  setConfirmUninstall(false)
                  void uninstall(pluginId, false).then((ok) => {
                    if (ok && currentPluginId.current === pluginId) navigate('/plugins')
                  })
                }}
              >
                仅卸载
              </button>
              <button
                className="lb-btn lb-btn-danger"
                onClick={() => {
                  setConfirmUninstall(false)
                  void uninstall(pluginId, true).then((ok) => {
                    if (ok && currentPluginId.current === pluginId) navigate('/plugins')
                  })
                }}
              >
                卸载并清除数据
              </button>
            </div>
          </div>
        </div>
      )}

      {confirmDeleteInstance && (
        <div
          className="lb-modal"
          role="dialog"
          aria-modal="true"
          onClick={() => setConfirmDeleteInstance(false)}
        >
          <div className="lb-modal-card" onClick={(event) => event.stopPropagation()}>
            <div className="lb-modal-head">
              <strong>删除账号「{currentLabel || '默认账号'}」</strong>
            </div>
            <div className="lb-hint">
              删除后这个账号停止采集与展示，但已采集的历史数据会保留；之后重新添加账号并登录即可继续使用。此操作不可撤销。
            </div>
            <div className="lb-modal-actions">
              <button className="lb-btn" onClick={() => setConfirmDeleteInstance(false)}>
                取消
              </button>
              <button
                className="lb-btn lb-btn-danger"
                disabled={instanceBusy}
                onClick={() => void removeInstance()}
              >
                删除账号
              </button>
            </div>
          </div>
        </div>
      )}

      <PluginLoginDialog />
    </div>
  )
}

/** 一个指标组：默认只露最近 3 条，展开后给全部 */
function RawGroupView({
  displayName,
  unit,
  records,
}: {
  displayName: string
  unit: string
  records: { timestamp: number; value: number; detail: string }[]
}) {
  const [expanded, setExpanded] = useState(false)
  const shown = expanded ? records : records.slice(0, PREVIEW_COUNT)
  return (
    <div className="lb-raw-group">
      <div className="lb-raw-head">
        <strong>{displayName}</strong>
        <span className="lb-pill">{records.length} 条</span>
      </div>
      {shown.map((record) => (
        <div className="lb-raw-row" key={`${record.timestamp}-${record.value}`}>
          <span>{new Date(record.timestamp).toLocaleString()}</span>
          <span className="lb-mono">
            {record.value}
            {unit}
          </span>
          <span className="lb-hint">{record.detail}</span>
        </div>
      ))}
      {records.length > PREVIEW_COUNT && (
        <button className="lb-btn lb-btn-ghost" onClick={() => setExpanded((current) => !current)}>
          {expanded ? '收起' : `展开全部 ${records.length} 条`}
        </button>
      )}
    </div>
  )
}
