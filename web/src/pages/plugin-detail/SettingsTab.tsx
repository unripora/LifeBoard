import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { bridge } from '../../bridge'
import type { DatasetAuthListDto, PluginRowDto, SkinAuthRecordDto } from '../../bridge/types'
import { PluginNetworkBlock } from '../../components/settings/PluginNetworkBlock'
import { PluginSurfaceBlock } from '../../components/settings/PluginSurfaceBlock'
import { usePluginDetail, type RawRangeKey } from '../../store/pluginDetail'
import { usePlugins } from '../../store/plugins'
import { readSurfaceAuth, writeSurfaceAuth } from '../../store/surface'

const RANGE_LABELS: { key: RawRangeKey; label: string }[] = [
  { key: 'TODAY', label: '今天' },
  { key: 'YESTERDAY', label: '昨天' },
  { key: 'LAST7', label: '近 7 天' },
  { key: 'LAST30', label: '近 30 天' },
  { key: 'ALL', label: '全部' },
  { key: 'CUSTOM', label: '自定义' },
]

const PREVIEW_COUNT = 3

/**
 * 插件详情页的「设置」页签。
 *
 * 收纳所有插件通用的卡片块：账号、插件信息、全部数据、网络代理与操作。
 * 这些内容与插件自己画什么无关，所以从页面骨架里独立出来，避免详情页主文件
 * 被通用逻辑撑大；插件自定义内容只留在「插件」或插件声明的页签里。
 */
export function PluginDetailSettings({
  pluginId,
  instanceId,
  info,
  instanceOptions,
  instanceLabels,
  currentLabel,
  currentRawLabel,
  onSwitchInstance,
}: {
  pluginId: string
  instanceId: string
  info: PluginRowDto
  instanceOptions: { instanceId: string; label: string }[]
  instanceLabels: string[]
  currentLabel: string
  currentRawLabel: string
  onSwitchInstance: (instanceId: string) => void
}) {
  const navigate = useNavigate()
  const range = usePluginDetail((s) => s.range)
  const customFrom = usePluginDetail((s) => s.customFrom)
  const customTo = usePluginDetail((s) => s.customTo)
  const raw = usePluginDetail((s) => s.raw)
  const rawLoading = usePluginDetail((s) => s.rawLoading)
  const selectRange = usePluginDetail((s) => s.selectRange)
  const revoke = usePluginDetail((s) => s.revoke)
  const clearData = usePluginDetail((s) => s.clearData)
  const uninstall = usePluginDetail((s) => s.uninstall)
  const createInstance = usePluginDetail((s) => s.createInstance)
  const renameInstance = usePluginDetail((s) => s.renameInstance)
  const deleteInstance = usePluginDetail((s) => s.deleteInstance)
  const startLogin = usePlugins((s) => s.startLogin)

  const [confirmUninstall, setConfirmUninstall] = useState(false)
  const [confirmClear, setConfirmClear] = useState(false)
  const [confirmDeleteInstance, setConfirmDeleteInstance] = useState(false)
  const [renameOpen, setRenameOpen] = useState(false)
  const [renameValue, setRenameValue] = useState('')
  const [instanceBusy, setInstanceBusy] = useState(false)
  // 沉浸式权限：首次进入由确认面板授予，这里只展示状态并允许撤销
  const [surfaceAuth, setSurfaceAuth] = useState(false)
  // 皮肤授权（M5）：按具体站点记忆，可在这里整体撤销
  const [skinRecords, setSkinRecords] = useState<SkinAuthRecordDto[]>([])
  // 数据共享（C2）：provider/consumer 两个方向的声明与授权总览
  const [datasetAuth, setDatasetAuth] = useState<DatasetAuthListDto | null>(null)
  const [datasetBusy, setDatasetBusy] = useState(false)
  const [datasetError, setDatasetError] = useState('')
  // 首次授权弹层：确认后才写入授权，避免误点
  const [grantTarget, setGrantTarget] = useState<{
    providerPluginId: string
    providerName: string
    providerInstanceId: string
    datasetKey: string
    displayName: string
    schemaVersion: number
  } | null>(null)
  // 清空数据集前的确认（只清这一份数据）
  const [clearTarget, setClearTarget] = useState<{
    providerPluginId: string
    datasetKey: string
    displayName: string
  } | null>(null)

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
    if (!pluginId) {
      setDatasetAuth(null)
      return
    }
    let cancelled = false
    void bridge
      .call('plugin.dataset.auth.list', { pluginId })
      .then((res) => {
        if (!cancelled) setDatasetAuth(res)
      })
      .catch(() => {
        // 老宿主没有该能力：不展示数据共享区块，不影响详情页其余内容
        if (!cancelled) setDatasetAuth(null)
      })
    return () => {
      cancelled = true
    }
  }, [pluginId])

  /** 重新拉取授权总览（授权/撤销后调用，以宿主结果为准） */
  function reloadDatasetAuth() {
    if (!pluginId) return
    void bridge
      .call('plugin.dataset.auth.list', { pluginId })
      .then((res) => setDatasetAuth(res))
      .catch(() => undefined)
  }

  /** 首次授权：确认弹层点「授权」后写入 */
  async function confirmDatasetGrant() {
    if (!grantTarget || datasetBusy) return
    setDatasetBusy(true)
    setDatasetError('')
    try {
      await bridge.call('plugin.dataset.auth.grant', {
        consumerPluginId: pluginId,
        providerPluginId: grantTarget.providerPluginId,
        providerInstanceId: grantTarget.providerInstanceId,
        datasetKey: grantTarget.datasetKey,
        schemaVersion: grantTarget.schemaVersion,
      })
      setGrantTarget(null)
      reloadDatasetAuth()
    } catch (error) {
      // 宿主已给出具体原因（未声明/实例无数据/schema 不一致），留在弹层展示
      setDatasetError(error instanceof Error ? error.message : String(error))
    } finally {
      setDatasetBusy(false)
    }
  }

  /** 撤销一条具体授权 */
  async function revokeDatasetGrant(
    consumerPluginId: string,
    providerPluginId: string,
    datasetKey: string,
    schemaVersion: number,
    providerInstanceId: string,
  ) {
    if (datasetBusy) return
    setDatasetBusy(true)
    try {
      await bridge.call('plugin.dataset.auth.revoke', {
        consumerPluginId,
        providerPluginId,
        providerInstanceId,
        datasetKey,
        schemaVersion,
      })
      reloadDatasetAuth()
    } finally {
      setDatasetBusy(false)
    }
  }

  /** 撤销该插件在两个方向上的全部数据共享授权 */
  async function revokeAllDatasetGrants() {
    if (!pluginId || datasetBusy) return
    setDatasetBusy(true)
    try {
      await bridge.call('plugin.dataset.auth.revokeAll', { pluginId })
      reloadDatasetAuth()
    } finally {
      setDatasetBusy(false)
    }
  }

  /** 清空单个数据集：只删这一份数据，授权记录保留 */
  async function clearDataset() {
    if (!clearTarget || datasetBusy) return
    setDatasetBusy(true)
    setDatasetError('')
    try {
      await bridge.call('plugin.dataset.clear', {
        providerPluginId: clearTarget.providerPluginId,
        datasetKey: clearTarget.datasetKey,
      })
      setClearTarget(null)
      reloadDatasetAuth()
    } catch (error) {
      setDatasetError(error instanceof Error ? error.message : String(error))
    } finally {
      setDatasetBusy(false)
    }
  }

  /** 添加账号：建实例后直接进入该实例的登录流程 */
  async function addAccount() {
    if (instanceBusy) return
    setInstanceBusy(true)
    try {
      const created = await createInstance(pluginId)
      if (!created) return
      onSwitchInstance(created)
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
      if (await renameInstance(pluginId, instanceId, label)) setRenameOpen(false)
    } finally {
      setInstanceBusy(false)
    }
  }

  /** 删除非默认账号：只停用该账号的采集，历史数据保留 */
  async function removeInstance() {
    if (!instanceId || instanceBusy) return
    setInstanceBusy(true)
    try {
      const ok = await deleteInstance(pluginId, instanceId)
      setConfirmDeleteInstance(false)
      if (ok) onSwitchInstance('')
    } finally {
      setInstanceBusy(false)
    }
  }

  return (
    <>
      <div className="lb-block">
        <div className="lb-block-title">账号</div>
        <div className="lb-hint">
          每个账号独立登录、独立采集与展示，数据不会跨账号合并。
        </div>
        <div className="lb-range-chips" style={{ marginTop: 8 }}>
          {instanceOptions.map((item, index) => (
            <button
              key={item.instanceId || 'default'}
              className={`lb-chip${instanceId === item.instanceId ? ' lb-chip-active' : ''}`}
              onClick={() => onSwitchInstance(item.instanceId)}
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
          {instanceId && (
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

      <details className="lb-block">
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

      <details className="lb-block">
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
                onChange={(event) => void selectRange('CUSTOM', event.target.value, customTo)}
              />
            </label>
            <label>
              <span>到</span>
              <input
                type="date"
                value={customTo}
                onChange={(event) => void selectRange('CUSTOM', customFrom, event.target.value)}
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

      <PluginNetworkBlock pluginId={pluginId} />

      {info.surfaceAvailable && <PluginSurfaceBlock pluginId={pluginId} />}

      {datasetAuth && (datasetAuth.provider.length > 0 || datasetAuth.consumer.length > 0) && (
        <details className="lb-block">
          <summary>数据共享</summary>
          <div className="lb-hint">
            「提供的数据」是本插件发布给其他插件的数据；「读取的数据」是本插件声明要读取的数据。
            只有在你授权后，对方才能读取；撤销后立即停止。
          </div>

          {datasetAuth.provider.length > 0 && (
            <div style={{ marginTop: 8 }}>
              <div className="lb-block-title">提供的数据</div>
              {datasetAuth.provider.map((row) => (
                <div className="lb-raw-group" key={row.key}>
                  <div className="lb-raw-head">
                    <strong>{row.displayName || row.key}</strong>
                    <span className="lb-pill">schema v{row.schema}</span>
                    <button
                      className="lb-btn lb-btn-ghost"
                      disabled={datasetBusy || row.usage.every((item) => item.recordCount === 0)}
                      onClick={() => {
                        setDatasetError('')
                        setClearTarget({
                          providerPluginId: pluginId,
                          datasetKey: row.key,
                          displayName: row.displayName || row.key,
                        })
                      }}                    >
                      清空数据
                    </button>
                  </div>
                  {row.usage.length === 0 ? (
                    <div className="lb-hint">还没有账号发布数据。</div>
                  ) : (
                    row.usage.map((item) => (
                      <div className="lb-hint" key={item.instanceId || 'default'}>
                        {datasetInstanceLabel(item.instanceId)}：{item.recordCount} 条 ·{' '}
                        {formatDatasetBytes(item.totalBytes)}
                      </div>
                    ))
                  )}
                  {row.grants.length === 0 ? (
                    <div className="lb-hint">还没有插件获得读取授权。</div>
                  ) : (
                    row.grants.map((grant, index) => (
                      <div
                        className="lb-raw-row"
                        key={`${grant.consumerPluginId}-${grant.providerInstanceId}-${index}`}
                      >
                        <span>{grant.consumerName || grant.consumerPluginId}</span>
                        <span className="lb-hint">
                          {datasetInstanceLabel(grant.providerInstanceId)}
                        </span>
                        <button
                          className="lb-btn lb-btn-ghost"
                          disabled={datasetBusy}
                          onClick={() =>
                            void revokeDatasetGrant(
                              grant.consumerPluginId,
                              pluginId,
                              row.key,
                              row.schema,
                              grant.providerInstanceId,
                            )
                          }
                        >
                          撤销
                        </button>
                      </div>
                    ))
                  )}
                </div>
              ))}
            </div>
          )}

          {datasetAuth.consumer.length > 0 && (
            <div style={{ marginTop: 8 }}>
              <div className="lb-block-title">读取的数据</div>
              {datasetAuth.consumer.map((row) => (
                <div className="lb-raw-group" key={`${row.providerPluginId}:${row.datasetKey}`}>
                  <div className="lb-raw-head">
                    <strong>{row.displayName || row.datasetKey}</strong>
                    <span className="lb-pill">{row.providerName || row.providerPluginId}</span>
                  </div>
                  {!row.providerName ? (
                    <div className="lb-hint">提供方未安装。</div>
                  ) : row.declarationSchema === null ? (
                    <div className="lb-hint">提供方没有声明该数据集。</div>
                  ) : row.declarationSchema !== row.schemaVersion ? (
                    <div className="lb-hint">
                      schema 不一致：本插件声明 v{row.schemaVersion}，提供方为 v
                      {row.declarationSchema}。
                    </div>
                  ) : row.instances.length === 0 ? (
                    <div className="lb-hint">提供方还没有发布数据。</div>
                  ) : (
                    row.instances.map((providerInstanceId) => {
                      const granted = row.grants.some(
                        (grant) => grant.providerInstanceId === providerInstanceId,
                      )
                      const usage = row.usage.find(
                        (item) => item.instanceId === providerInstanceId,
                      )
                      return (
                        <div className="lb-raw-row" key={providerInstanceId || 'default'}>
                          <span>{datasetInstanceLabel(providerInstanceId)}</span>
                          {usage && (
                            <span className="lb-hint">
                              {usage.recordCount} 条 · {formatDatasetBytes(usage.totalBytes)}
                            </span>
                          )}
                          <span className="lb-hint">{granted ? '已授权' : '未授权'}</span>
                          {granted ? (
                            <button
                              className="lb-btn lb-btn-ghost"
                              disabled={datasetBusy}
                              onClick={() =>
                                void revokeDatasetGrant(
                                  pluginId,
                                  row.providerPluginId,
                                  row.datasetKey,
                                  row.schemaVersion,
                                  providerInstanceId,
                                )
                              }
                            >
                              撤销
                            </button>
                          ) : (
                            <button
                              className="lb-btn"
                              disabled={datasetBusy}
                              onClick={() => {
                                setDatasetError('')
                                setGrantTarget({
                                  providerPluginId: row.providerPluginId,
                                  providerName: row.providerName || row.providerPluginId,
                                  providerInstanceId,
                                  datasetKey: row.datasetKey,
                                  displayName: row.displayName || row.datasetKey,
                                  schemaVersion: row.schemaVersion,
                                })
                              }}
                            >
                              授权读取
                            </button>
                          )}
                        </div>
                      )
                    })
                  )}
                </div>
              ))}
            </div>
          )}

          {datasetAuth.provider.reduce((sum, row) => sum + row.grants.length, 0) +
            datasetAuth.consumer.reduce((sum, row) => sum + row.grants.length, 0) >
            0 && (
            <div className="lb-detail-actions" style={{ marginTop: 8 }}>
              <button
                className="lb-btn lb-btn-danger"
                disabled={datasetBusy}
                onClick={() => void revokeAllDatasetGrants()}
              >
                撤销全部数据共享
              </button>
            </div>
          )}
        </details>
      )}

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
                    if (ok) navigate('/plugins')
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
                    if (ok) navigate('/plugins')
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
      {grantTarget && (
        <div
          className="lb-modal"
          role="dialog"
          aria-modal="true"
          onClick={() => {
            if (!datasetBusy) setGrantTarget(null)
          }}
        >
          <div className="lb-modal-card" onClick={(event) => event.stopPropagation()}>
            <div className="lb-modal-head">
              <strong>授权读取「{grantTarget.displayName}」</strong>
            </div>
            <div className="lb-hint">
              将授权「{info.displayName}」读取 {grantTarget.providerName} 的
              「{grantTarget.displayName}」数据（{datasetInstanceLabel(grantTarget.providerInstanceId)}，
              schema v{grantTarget.schemaVersion}）。授权只对当前声明有效；对方修改声明后需要重新授权。
            </div>
            {datasetError && <div className="lb-hint">{datasetError}</div>}
            <div className="lb-modal-actions">
              <button
                className="lb-btn"
                disabled={datasetBusy}
                onClick={() => setGrantTarget(null)}
              >
                取消
              </button>
              <button
                className="lb-btn lb-btn-primary"
                disabled={datasetBusy}
                onClick={() => void confirmDatasetGrant()}
              >
                授权
              </button>
            </div>
          </div>
        </div>
      )}
      {clearTarget && (
        <div
          className="lb-modal"
          role="dialog"
          aria-modal="true"
          onClick={() => {
            if (!datasetBusy) setClearTarget(null)
          }}
        >
          <div className="lb-modal-card" onClick={(event) => event.stopPropagation()}>
            <div className="lb-modal-head">
              <strong>清空「{clearTarget.displayName}」</strong>
            </div>
            <div className="lb-hint">
              将删除本插件该数据集的全部记录（所有账号实例）。授权记录与其他数据集不受影响；
              已读取过的插件下次只能从剩余数据继续。
            </div>
            {datasetError && <div className="lb-hint">{datasetError}</div>}
            <div className="lb-modal-actions">
              <button
                className="lb-btn"
                disabled={datasetBusy}
                onClick={() => setClearTarget(null)}
              >
                取消
              </button>
              <button
                className="lb-btn lb-btn-danger"
                disabled={datasetBusy}
                onClick={() => void clearDataset()}
              >
                清空
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}

/** 账号实例的展示名：默认实例的 id 是空串 */
function datasetInstanceLabel(instanceId: string): string {
  return instanceId ? instanceId : '默认账号'
}

/** 数据集占用展示：小于 1 KiB 显示字节，避免出现 0.0 KB */
function formatDatasetBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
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
