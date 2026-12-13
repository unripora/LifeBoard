import type { MediaStatus } from '../media/player'
import type { SurfacePhase } from '../store/surface'

/**
 * 沉浸页容器的输入：身份、展示信息与站内位置。
 *
 * **刻意不接受完整 URL**：地址必须由后端用 `plugin.web.page`（purpose: 'surface'）
 * 重新解析——入口手里的卡片数据可能已经过期，每次进入都重新解析是现有语义。
 * `route` 只是「打开哪个位置」的相对标识，由插件自己拼进地址，宿主不拼。
 */
export interface SurfaceOpenInput {
  pluginId: string
  /** 账号实例；空串表示默认实例 */
  instanceId?: string
  /** 浮标/覆盖层展示用；缺省时按 pluginId 兜底 */
  label?: string
  icon?: string
  /** 站内位置（如某条记录的 id/路径）；为空表示打开首页 */
  route?: string
}

/**
 * 注入请求。
 *
 * 目前只有原生容器会用到；iframe 后端的皮肤由宿主按 `resolutionId`
 * 通过 `surface.skin.set` 完成，前端传入的 CSS/JS 一律不执行。
 */
export interface SurfaceInjectInput {
  css?: string
  js?: string
}

/**
 * 容器事件。
 *
 * 宿主 UI（覆盖层、浮标、顶栏）只依赖这些事件，不感知平台：
 * - `phase`：三态变化；iframe 后端由 surface store 映射，原生后端由窗口/Activity 生命周期映射
 * - `navigated`：页面发生顶层导航；iframe 跨域拿不到，原生容器才会上报
 * - `media`：当前沉浸页插件的播放状态
 */
export type SurfaceContainerEvent =
  | { type: 'phase'; phase: SurfacePhase }
  | { type: 'navigated'; url: string }
  | { type: 'media'; pluginId: string; status: MediaStatus }

/**
 * 沉浸页渲染后端（阶段 0 抽象）。
 *
 * 现状只有 iframe 后端：状态机、授权、地址解析、皮肤门都在 `store/surface.ts`，
 * 容器实现只是把它包一层，让入口不再直接依赖 store。
 * 阶段 1 起新增 `SiteSurfaceActivity`（Android）与 `WebviewWindow`（桌面）后端，
 * 入口代码不变，只切换 [surfaceContainer](../surface/index.ts) 的实现。
 *
 * 安全约束写在实现侧，不进接口：未授权、未信任、地址不在白名单时 `open`
 * 必须失败且不创建任何窗口。
 */
export interface SurfaceContainer {
  readonly backend: 'iframe' | 'native'
  /** 打开/回到前台；重复调用等价于切换插件 */
  open(input: SurfaceOpenInput): Promise<void>
  /** 折叠：保留浮标，释放页面 */
  collapse(): Promise<void>
  /** 关闭：销毁页面并清理状态 */
  close(): Promise<void>
  /** 向页面注入样式/脚本；iframe 后端为 no-op */
  inject(input: SurfaceInjectInput): Promise<void>
  /** 订阅容器事件，返回解绑函数 */
  onEvent(handler: (event: SurfaceContainerEvent) => void): () => void
}
