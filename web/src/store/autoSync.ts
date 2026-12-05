import { bridge } from '../bridge'

/**
 * 自动同步调度（M4b）。
 *
 * 两个触发源：
 * 1. **改动后防抖**：任务、规则、面板布局、打卡等写方法成功后，30 秒没有新改动就上传一次；
 *    只写不拉，避免每次改动都跑完整同步。
 * 2. **间隔检查**：应用启动、回到前台、窗口获得焦点时，距上次成功同步超过配置间隔就跑一次完整同步。
 *
 * 调度放在前端而不是写路径里：`bridge.call` 统一广播成功方法名，
 * 这里按方法名判断是否为写操作。这样不用在每条 Rust/Kotlin 写路径上埋标记。
 */

/** 写操作的方法名后缀。`settings.*` 与 `sync.*` 单独排除，避免配置本身引发同步。 */
const MUTATION_SUFFIX = /\.(save|delete|set|add|move|rename|enabled|restore|create|update|markDone|reevaluate)$/
const DEBOUNCE_MS = 30_000

let debounceTimer: ReturnType<typeof setTimeout> | null = null
let running = false
let started = false

async function run(reason: string) {
  if (running) return
  running = true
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
  if (debounceTimer) clearTimeout(debounceTimer)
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
    if (method === 'settings.set' && settingKey?.startsWith('web.panel.grid.')) {
      scheduleUpload()
      return
    }
    if (method.startsWith('settings.') || method.startsWith('sync.')) return
    if (MUTATION_SUFFIX.test(method)) scheduleUpload()
  })

  const check = () => {
    if (document.visibilityState === 'visible') void intervalCheck()
  }
  document.addEventListener('visibilitychange', check)
  window.addEventListener('focus', check)

  void intervalCheck()
}
