import { bridge } from '../bridge'
import type { BridgeMethod } from '../bridge/types'

/**
 * 自动同步调度（M4b）。
 *
 * 两个触发源：
 * 1. **改动后防抖**：任务、规则、面板布局、打卡等写方法成功后，30 秒没有新改动就同步一次。
 * 2. **间隔检查**：应用启动、回到前台、窗口获得焦点时，距上次成功同步超过配置间隔就跑一次完整同步。
 *
 * 调度放在前端而不是写路径里：`bridge.call` 统一广播成功方法名，
 * 这里只识别明确会修改同步数据的写方法，插件采集与设备本地配置不触发上传。
 */

/** 只列会修改同步数据的业务写方法，新增接口时需在这里确认其同步范围。 */
const SYNC_MUTATION_METHODS: ReadonlySet<string> = new Set<BridgeMethod>([
  'panel.tab.create',
  'panel.tab.rename',
  'panel.tab.delete',
  'panel.tab.move',
  'panel.tab.enabled',
  'panel.tab.restore',
  'panel.card.add',
  'panel.card.delete',
  'panel.card.enabled',
  'panel.card.move',
  'panel.card.moveTab',
  'panel.card.config',
  'panel.card.rebind',
  'panel.task.save',
  'panel.task.delete',
  'panel.task.enabled',
  'panel.task.markDone',
  'panel.task.reevaluate',
  'rules.toggle',
  'rules.delete',
  'rules.clearToday',
  'rules.save',
  'rules.source.create',
  'metrics.create',
])

/** 与同步快照的设置白名单一致；布局另按 web.panel.grid.* 前缀识别。 */
const SYNC_SETTING_KEYS = new Set(['theme_mode', 'custom_css', 'custom_palette', 'custom_themes'])
const DEBOUNCE_MS = 30_000

let debounceTimer: ReturnType<typeof setTimeout> | null = null
let running = false
let pendingChanges = false
let started = false

async function run(reason: '改动后' | '间隔检查') {
  if (running) {
    if (reason === '改动后') pendingChanges = true
    return
  }
  // 本轮会处理开始前的改动，合并尚未触发的防抖计时。
  if (debounceTimer) {
    clearTimeout(debounceTimer)
    debounceTimer = null
  }
  running = true
  pendingChanges = false
  try {
    // 触发前再确认一次开关与配置：未启用、未配置凭据、或当前平台没有同步能力时静默退出
    const status = await bridge.call('sync.config.get', undefined)
    if (!status.auto || !isConfigured(status)) return
    await bridge.call('sync.run', undefined)
    console.info(`[sync] 自动同步完成（${reason}）`)
  } catch (error) {
    // 自动同步失败不打扰用户，结果已写入 sync.last_result，可在设置页查看
    console.warn('[sync] 自动同步失败', error)
  } finally {
    running = false
    if (pendingChanges) scheduleUpload()
  }
}

/** 按当前通道判断配置是否完整。 */
function isConfigured(status: {
  channel: string
  url: string
  hasPassword: boolean
  cfEndpoint: string
  cfSpace: string
  hasToken: boolean
}): boolean {
  if (status.channel === 'cloudflare') {
    return Boolean(status.cfEndpoint && status.cfSpace && status.hasToken)
  }
  return Boolean(status.url && status.hasPassword)
}

function scheduleUpload() {
  pendingChanges = true
  if (debounceTimer) {
    clearTimeout(debounceTimer)
    debounceTimer = null
  }
  // 同步可能耗时超过防抖窗口；先保留改动，等本轮结束后再计时。
  if (running) return
  debounceTimer = setTimeout(() => {
    debounceTimer = null
    void run('改动后')
  }, DEBOUNCE_MS)
}

async function intervalCheck() {
  try {
    const status = await bridge.call('sync.config.get', undefined)
    if (!status.auto || !isConfigured(status)) return
    const intervalMs = Math.max(1, status.intervalHours || 6) * 3_600_000
    const last = Number(status.lastAt) || 0
    if (Date.now() - last >= intervalMs) {
      void run('间隔检查')
    }
  } catch {
    // 未配置或宿主不支持时静默跳过
  }
}

export function initAutoSync() {
  if (started || !bridge.isNative()) return
  started = true

  window.addEventListener('lb:bridge-call', (event) => {
    const { method, settingKey } = (event as CustomEvent<{ method: string; settingKey?: string }>).detail
    const syncedSetting = method === 'settings.set' && settingKey !== undefined && (
      SYNC_SETTING_KEYS.has(settingKey) || settingKey.startsWith('web.panel.grid.')
    )
    if (syncedSetting || SYNC_MUTATION_METHODS.has(method)) scheduleUpload()
  })

  const check = () => {
    if (document.visibilityState === 'visible') void intervalCheck()
  }
  document.addEventListener('visibilitychange', check)
  window.addEventListener('focus', check)

  void intervalCheck()
}
