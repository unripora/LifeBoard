import { useMedia, type MediaStatus } from '../media/player'
import { useSurface } from '../store/surface'
import type { SurfaceContainer, SurfaceOpenInput } from './container'

/**
 * iframe 后端：阶段 0 的现状实现。
 *
 * 只把 `store/surface.ts` 的动作包成容器接口：
 * - 渲染仍由 `SurfaceHost` 走 iframe，本文件不碰 DOM；
 * - 皮肤注入仍由宿主按 `resolutionId` 完成，`inject` 刻意不做任何事；
 * - 事件从 store 的 phase 与播放器快照映射，与浮标/覆盖层现在的观测方式一致。
 *
 * 之所以先包一层而不是直接改渲染：入口先与具体渲染方式解耦，
 * 阶段 1 换原生容器时只改这里与 `surface/index.ts`，页面入口不用再动。
 */
export function createIframeSurfaceContainer(): SurfaceContainer {
  return {
    backend: 'iframe',

    open(input: SurfaceOpenInput) {
      return useSurface.getState().enter(input.pluginId, {
        label: input.label,
        icon: input.icon,
        instanceId: input.instanceId,
        route: input.route,
      })
    },

    collapse() {
      return useSurface.getState().collapse()
    },

    close() {
      return useSurface.getState().close()
    },

    inject() {
      // iframe 后端的皮肤由宿主按 resolutionId 注入（surface.skin.set），
      // 前端传入的 CSS/JS 一律不执行；保留接口是为了与原生容器对齐。
      return Promise.resolve()
    },

    onEvent(handler) {
      let lastPhase = useSurface.getState().phase
      const offPhase = useSurface.subscribe((state) => {
        if (state.phase === lastPhase) return
        lastPhase = state.phase
        handler({ type: 'phase', phase: state.phase })
      })

      // 媒体只在「播放器归属当前沉浸页插件」时上报：
      // 别的插件的播放不能让容器以为自己的页面在响。
      let lastMedia = mediaKey(useMedia.getState().pluginId, useMedia.getState().status, useSurface.getState().pluginId)
      const offMedia = useMedia.subscribe((state) => {
        const owner = useSurface.getState().pluginId
        const next = mediaKey(state.pluginId, state.status, owner)
        if (next === lastMedia) return
        lastMedia = next
        if (!owner || state.pluginId !== owner) return
        handler({ type: 'media', pluginId: owner, status: state.status })
      })

      return () => {
        offPhase()
        offMedia()
      }
    },
  }
}

/** 媒体快照的比对键；不属于当前沉浸页插件的播放记为失配（空串） */
function mediaKey(
  pluginId: string | null,
  status: MediaStatus,
  owner: string | null,
): string {
  if (!owner || pluginId !== owner) return ''
  return `${pluginId}:${status}`
}
