import type { PluginWebPageDto } from '../bridge/types'

/**
 * 沉浸式 Surface 的三态与多会话模型类型（仅类型声明，无运行时依赖）。
 *
 * - 前台只有一个会话（`phase === 'foreground'`）；其余会话折叠在 `collapsed` 列表里，
 *   每个条目保留自己的解析/皮肤门/缩略图与浮标位置，切换时按自然键（插件 + 实例）复用；
 * - 宿主用 `surfaceId` 定向操作会话，旧宿主不返回 `surfaceId` 时按 `sessionId` 兼容单实例；
 * - 折叠的会话保活，页面不重载；真正关闭才释放宿主容器与皮肤注册。
 */
export type SurfacePhase = 'closed' | 'foreground' | 'collapsed'
/** 前台的两种形态：大窗（主界面内嵌）与桌面小窗（独立窗口）。 */
export type SurfaceMode = 'large' | 'mini'

/**
 * 本次 surface 解析的皮肤门状态（M3）。
 *
 * - `idle`：尚未解析；
 * - `active`：原生注入已激活；
 * - `inactive`：无皮肤/未授权，但旧注册已确认清理，可以安全导航；
 * - `cleanup-pending`：旧注册尚未确认移除，不得创建 iframe；
 * - `blocked`：清理失败或声明了皮肤但宿主不支持，安全失败。
 */
export type SkinGate = 'idle' | 'active' | 'inactive' | 'cleanup-pending' | 'blocked'

/** 浮标位置：以视口右侧、顶部为基准，避免受侧栏宽度变化影响 */
export interface SurfaceBadgePos {
  right: number
  top: number
}

/** 沉浸页折叠 / 恢复的过渡动画（纯 CSS 动画，组件在 SurfaceMorph） */
export interface SurfaceMorphState {
  id: number
  /** collapse：页面吸进浮标；resume：从浮标展开回全屏 */
  kind: 'collapse' | 'resume'
  /** 原生容器最小化前抓的页面缩略图 data URL；缺省时用主题渐变替身卡 */
  image?: string | null
  /** 过渡归属的会话与展示信息：前台状态已清空时动画仍能完整渲染 */
  surfaceId?: string | null
  pluginId?: string | null
  pluginLabel?: string | null
  pluginIcon?: string | null
  badgePos?: SurfaceBadgePos
}

export interface SurfaceMetrics {
  /** 进入前基线（MB） */
  baselineMb: number | null
  /** 折叠、卸载并 trim 后的读数（MB） */
  afterCollapseMb: number | null
  /** baseline − afterCollapse，正数表示回收 */
  savedMb: number | null
  /** 折叠后这次 trim 自报的回收量（MB），仅作参考 */
  trimFreedMb: number | null
  /** 关闭后的补充读数，用于确认落回基线 */
  note: string | null
}

/** 折叠态保活会话（每个浮标对应一条） */
export interface CollapsedSurface {
  sessionId: string
  surfaceId: string | null
  pluginId: string
  pluginLabel: string | null
  pluginIcon: string | null
  instanceId: string
  route: string
  resolutionId: string | null
  skinGate: SkinGate
  skinReason: string | null
  keptSkinOnCollapse: boolean
  metrics: SurfaceMetrics
  collapsedFrame: string | null
  badgePos: SurfaceBadgePos
}

export interface SurfaceStore {
  phase: SurfacePhase
  /** 前台形态；折叠/关闭时保持上次值，重新打开默认 large */
  mode: SurfaceMode
  /** 小窗固定态（置顶、不可拖动、移出淡出） */
  pinned: boolean
  sessionId: string
  /** 宿主分配的会话令牌；旧宿主可能为 null */
  surfaceId: string | null
  pluginId: string | null
  /** 入口卡带来的展示名与图标，供浮标与顶栏复用；缺失时按 pluginId 兜底 */
  pluginLabel: string | null
  pluginIcon: string | null
  /** 当前沉浸页所属账号实例；空串表示默认实例 */
  instanceId: string
  /**
   * 本次进入的站内位置（`launchRoute`）；空串表示首页。
   * 只用于 surface 解析，由插件自己拼进地址，宿主不记录历史。
   */
  route: string
  /** 本次 surface 解析的 resolutionId；无外部页面时为空 */
  resolutionId: string | null
  /** 皮肤门状态；未声明皮肤时也会走一次 set 检查导航门 */
  skinGate: SkinGate
  skinReason: string | null
  /**
   * 皮肤授权弹层（M5）：本次快照声明了皮肤且尚未授权时出现。
   * 只展示插件与具体 origin，不做任何注入；拒绝后页面照常但安全降级。
   */
  skinPrompt: { resolutionId: string; origin: string | null } | null
  /** 首次进入的前台门：true 时只渲染授权确认，不加载页面 */
  needsAuth: boolean
  /** 原生容器最小化时保留了皮肤/解析状态；恢复时据此决定是否保留皮肤门 */
  keptSkinOnCollapse: boolean
  metrics: SurfaceMetrics
  /** 折叠态浮标基准位置（右侧/顶部为基准），拖动时实时更新并夹进视口 */
  badgePos: SurfaceBadgePos
  /** 折叠态保留的页面缩略图 data URL：仅用于点浮标恢复时的反向展开动画 */
  collapsedFrame: string | null
  /** 进行中的折叠/恢复过渡；null 表示无过渡 */
  morph: SurfaceMorphState | null
  /** 折叠保活的全部会话（含非前台插件；按打开顺序排列） */
  collapsed: CollapsedSurface[]
  /** 顶栏入口卡点击：进入前台并记录基线，不 trim；同键单飞合并连点 */
  enter: (
    pluginId: string,
    meta?: { label?: string; icon?: string; instanceId?: string; route?: string },
  ) => Promise<void>
  /** 用户在确认面板点「允许」：写记忆、采样基线、放行页面 */
  grant: () => Promise<void>
  /** 用户点「取消」：拒绝只作用于本次，不记忆 */
  deny: () => Promise<void>
  /** 折叠：前台会话移入折叠列表；原生容器最小化时保留皮肤/解析状态与页面缩略图 */
  collapse: (options?: { keepSkin?: boolean; snapshot?: string }) => Promise<void>
  /** 恢复：从折叠列表切回前台；先播「从浮标展开」替身卡动画，动画结束由 finishResume 切回前台 */
  resume: (target?: { sessionId?: string; surfaceId?: string | null }) => Promise<void>
  /** 替身卡展开动画结束：真正切回前台（原生容器据此重新显示） */
  finishResume: () => void
  /** 清掉替身卡过渡状态（折叠动画结束 / 恢复后原生容器已接管） */
  finishMorph: () => void
  /** 宿主返回 surfaceId 后绑定到当前前台会话 */
  bindSurfaceId: (surfaceId: string | null) => void
  /** 拖动中更新基准位置（不落盘） */
  setBadgePos: (pos: SurfaceBadgePos) => void
  /** 拖动结束：把基准位置写进宿主设置 */
  rememberBadge: () => Promise<void>
  /** 拖动某个折叠浮标：更新该会话位置并夹进视口 */
  setCollapsedBadgePos: (sessionId: string, pos: SurfaceBadgePos) => void
  /** 某个折叠浮标拖动结束：落盘位置 */
  rememberCollapsedBadge: (sessionId: string) => Promise<void>
  /** 宿主最小化事件补图：按会话编号更新已折叠条目的缩略图 */
  updateCollapsedFrame: (snapshot: string, target?: { sessionId?: string; surfaceId?: string | null }) => void
  /** 宿主关闭事件：移除对应折叠条目（前台由 close 处理） */
  dropCollapsed: (target?: { sessionId?: string; surfaceId?: string | null }) => void
  /** 关闭单个折叠会话：释放宿主容器与皮肤注册 */
  closeCollapsed: (sessionId: string) => Promise<void>
  /** 解析结果就绪后激活皮肤注入（M3）；是否允许挂 iframe 由 skinGate 表达 */
  prepareSkin: (page: PluginWebPageDto | null) => Promise<void>
  /** 允许当前快照在该站点运行皮肤：写入逐字段授权后再激活（M5） */
  allowSkin: () => Promise<void>
  /** 拒绝本次皮肤授权：不写记录，页面照常，注入安全降级 */
  denySkin: () => Promise<void>
  /** 失效并清理本次皮肤的注册；不阻塞调用方 */
  releaseSkin: () => Promise<void>
  /** 长按浮标：停止后台任务后关闭；P2 接媒体后先停播放再走这里 */
  stop: () => Promise<void>
  /** 关闭当前前台：释放容器、trim、采样落回 */
  close: () => Promise<void>
  /** 切换大窗/小窗；只改形态，不动会话 */
  setMode: (mode: SurfaceMode) => void
  /** 切换小窗固定；关闭与折叠时复位 */
  setPinned: (pinned: boolean) => void
}
