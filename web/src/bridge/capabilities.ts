import { invoke, isTauri } from '@tauri-apps/api/core'
import { create } from 'zustand'

/**
 * 平台能力协商（D10）。
 *
 * 同一份 `web/dist` 要跑在 Windows / Linux / macOS / Android / Docker 上，
 * 各端能力差异很大（通知监听、无障碍、屏幕时长、托盘……）。前端不按平台名猜功能，
 * 改为读取壳在首屏前声明的能力快照，按能力决定入口显隐。
 *
 * ## 三条硬约束
 *
 * 1. **fail-closed**：快照缺失、协议不识别、能力未声明或状态未知，一律按
 *    `unavailable` 处理，不猜测「应该能用」。
 * 2. **只控制显隐，不是授权**：能力声明 `notice.listen=available` 不代表桥会放行，
 *    核心与桥仍逐次校验；入口隐藏后直接调桥同样必须被拒。
 * 3. **合并取更受限**：同一能力多个来源声明时，按
 *    `unavailable > permission_required > degraded > available` 取最保守的状态。
 *
 * ## 快照从哪来
 *
 * - Android：页面加载前注入 `window.__lifeboardCapabilities`，
 *   同时保留 `lifeboardNative.capabilities(token)` 同步快照（校验主页面令牌后返回 JSON）。
 * - 桌面 Tauri：管理命令 `shell_capabilities`（与 `shell_frontend_ready` 同类，
 *   不属于 `BridgeContract` 的业务方法）。
 * - Docker：`GET /api/capabilities`（Phase 2 落地；前端已按同结构读取）。
 *
 * 多个来源同时存在时按上面的合并规则收敛；一个都没有就返回 `null`，
 * 由调用方用基础 UI 渲染，不白屏。
 */

export type CapabilityState = 'available' | 'permission_required' | 'degraded' | 'unavailable'

/**
 * 前端已使用的能力名（点分小写，发布后不复用）。
 *
 * 新增能力前先改这里，再让各壳声明；未声明的能力按 `unavailable` 处理，
 * 所以新增一个名字不会让旧壳的界面出现「看起来能用」的入口。
 */
export type CapabilityName =
  | 'notice.listen'
  | 'notice.send'
  | 'automation.accessibility'
  | 'screenTime'
  | 'tray'
  | 'scheduler'
  | 'secret.keystore'
  | 'lsposed'

export interface CapabilityEntry {
  state: CapabilityState
  /** 该能力首次出现的协议版本 */
  since: number
  /** 授权/降级原因，供界面给出可操作的提示（如 `notification_listener`） */
  hint?: string
}

export interface CapabilitiesSnapshot {
  protocol: number
  platform: string
  coreVersion: string
  shellVersion: string
  capabilities: Record<string, CapabilityEntry>
}

/** 状态优先级：数值越大越受限，合并时取最大 */
const SEVERITY: Record<CapabilityState, number> = {
  available: 0,
  degraded: 1,
  permission_required: 2,
  unavailable: 3,
}

function isState(value: unknown): value is CapabilityState {
  return typeof value === 'string' && value in SEVERITY
}

function readEntry(raw: unknown): CapabilityEntry | null {
  if (!raw || typeof raw !== 'object') return null
  const record = raw as Record<string, unknown>
  const entry: CapabilityEntry = {
    state: isState(record.state) ? record.state : 'unavailable',
    since: typeof record.since === 'number' ? record.since : 0,
  }
  if (typeof record.hint === 'string') entry.hint = record.hint
  return entry
}

/**
 * 校验并归一化一个快照。
 *
 * 结构不对（不是对象、没有合法 `protocol`）返回 `null`；能力项里状态非法的
 * 单项按 `unavailable` 收下，而不是整份丢掉——一个看不懂的新状态不该拖垮其它能力。
 */
function normalizeCapabilities(raw: unknown): CapabilitiesSnapshot | null {
  if (!raw || typeof raw !== 'object') return null
  const record = raw as Record<string, unknown>
  if (typeof record.protocol !== 'number' || record.protocol < 1) return null

  const capabilities: Record<string, CapabilityEntry> = {}
  const source = record.capabilities
  if (source && typeof source === 'object') {
    for (const [name, value] of Object.entries(source as Record<string, unknown>)) {
      const entry = readEntry(value)
      if (entry) capabilities[name] = entry
    }
  }
  return {
    protocol: record.protocol,
    platform: typeof record.platform === 'string' ? record.platform : 'unknown',
    coreVersion: typeof record.coreVersion === 'string' ? record.coreVersion : '',
    shellVersion: typeof record.shellVersion === 'string' ? record.shellVersion : '',
    capabilities,
  }
}

/**
 * 合并多份快照（D10）。
 *
 * 能力集合取交集：只有所有来源都声明的能力才算存在，避免某一端把没落实的能力
 * 说成可用；同一能力的状态取更受限的那个。没有有效快照时返回 `null`。
 */
function mergeCapabilities(snapshots: Array<CapabilitiesSnapshot | null>): CapabilitiesSnapshot | null {
  const valid = snapshots.filter((item): item is CapabilitiesSnapshot => item != null)
  if (valid.length === 0) return null

  const merged: Record<string, CapabilityEntry> = {}
  for (const [name, entry] of Object.entries(valid[0].capabilities)) {
    if (!valid.every((snapshot) => snapshot.capabilities[name])) continue
    let state = entry.state
    let hint = entry.hint
    for (const snapshot of valid.slice(1)) {
      const other = snapshot.capabilities[name]
      if (SEVERITY[other.state] > SEVERITY[state]) {
        state = other.state
        hint = other.hint
      }
    }
    merged[name] = hint ? { state, since: entry.since, hint } : { state, since: entry.since }
  }
  return { ...valid[0], capabilities: merged }
}

type CapabilityWindow = Window & {
  __lifeboardCapabilities?: unknown
  /** 安卓壳同步快照（返回 JSON 字符串） */
  lifeboardNative?: { capabilities?: (token: string) => string | null }
  __lifeboardBridgeToken?: string
}

function readInjected(): unknown {
  return (window as CapabilityWindow).__lifeboardCapabilities
}

function readAndroidSync(): unknown {
  const target = window as CapabilityWindow
  const native = target.lifeboardNative
  const token = target.__lifeboardBridgeToken
  if (!native?.capabilities || !token) return null
  try {
    return JSON.parse(native.capabilities(token) ?? 'null') as unknown
  } catch {
    return null
  }
}

async function readTauri(): Promise<unknown> {
  try {
    return await invoke<unknown>('shell_capabilities')
  } catch {
    // 旧壳还没有这个命令：当作没有快照，走基础 UI
    return null
  }
}

async function readHttp(): Promise<unknown> {
  try {
    const response = await fetch('/api/capabilities', { headers: { accept: 'application/json' } })
    if (!response.ok) return null
    return (await response.json()) as unknown
  } catch {
    return null
  }
}

/**
 * 依次收集所有可用来源后取交集。
 *
 * 安卓同时有注入与同步两个来源：注入是页面加载前的静态值，同步调用能反映
 * 「刚从系统设置授权回来」的最新状态，两者合并才符合 D10 的刷新要求。
 */
async function collect(): Promise<CapabilitiesSnapshot | null> {
  const sources: Array<CapabilitiesSnapshot | null> = [
    normalizeCapabilities(readInjected()),
    normalizeCapabilities(readAndroidSync()),
  ]
  const hasLocalSource = sources[0] != null || sources[1] != null
  if (isTauri()) sources.push(normalizeCapabilities(await readTauri()))
  else if (!hasLocalSource) {
    sources.push(normalizeCapabilities(await readHttp()))
  }
  return mergeCapabilities(sources)
}

interface CapabilitiesStore {
  snapshot: CapabilitiesSnapshot | null
  /** 是否已完成一次读取（无论成功与否）；用于区分「还没读」与「确实没有」 */
  loaded: boolean
  load: () => Promise<void>
}

let inflight: Promise<void> | null = null

export const useCapabilities = create<CapabilitiesStore>((set) => ({
  snapshot: null,
  loaded: false,

  async load() {
    // 启动与窗口聚焦都会触发；并发时复用同一次读取
    if (inflight) return inflight
    inflight = (async () => {
      try {
        set({ snapshot: await collect(), loaded: true })
      } finally {
        inflight = null
      }
    })()
    return inflight
  },
}))

/** 组件内订阅单个能力；只有状态变化时才会重渲染 */
export function useCapability(name: CapabilityName): CapabilityState {
  return useCapabilities((state) => {
    const entry = state.snapshot?.capabilities[name]
    return entry ? entry.state : 'unavailable'
  })
}
