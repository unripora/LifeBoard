import type { SurfaceContainer } from './container'
import { createIframeSurfaceContainer } from './iframeContainer'

export type {
  SurfaceContainer,
  SurfaceContainerEvent,
  SurfaceInjectInput,
  SurfaceOpenInput,
} from './container'

/**
 * 当前平台的沉浸页容器。
 *
 * 阶段 0：只有 iframe 实现，行为与改造前一致。
 * 阶段 1 起在这里按平台切换——Android 用独立 WebView 容器，桌面用 WebviewWindow；
 * 页面入口与 `SurfaceHost` 只认 [SurfaceContainer]，不再直接依赖具体渲染方式。
 */
export const surfaceContainer: SurfaceContainer = createIframeSurfaceContainer()
