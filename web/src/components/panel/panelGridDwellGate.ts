/**
 * 悬浮落点门（文件夹式）：GridStack 原生拖动手柄/浮动卡仍跟手，但暂缓引擎排版，仅在手指停留
 * 目标区满 DWELL_MS 才让位（调用原生 moveNodeCheck）或进入叠放候选。抬手前不保存。
 * 非 React 纯适配，索引/状态见 panelGridDwell；未锁定就抬手时原生引擎回到原布局。
 */
import { HoverDwell, type DwellZone } from './panelGridDwell'
import { findDropTarget } from './panelGridDrop'
import { PANEL_GRID_ROW_HEIGHT } from './panelGrid'

interface Node {
  id?: string
  x?: number
  y?: number
  w?: number
  h?: number
  el?: HTMLElement
}
interface Engine {
  nodes: Node[]
  moveNodeCheck: (node: Node, opts: unknown) => boolean
}
export interface GridGateApi {
  engine: Engine
  getColumn: () => number
  cellWidth: () => number
  el: HTMLElement
}

/** 开始一次门控（在 dragstart 事件里立即安装）。返回 { point, dispose }。 */
export function attachGridDwellGate(
  grid: GridGateApi,
  dragged: Node,
  dwell: HoverDwell,
  callbacks: {
    onStackPreview: (targetId: string) => void
    onStackPreviewClear: () => void
    onGridAzul: () => void
    /** 让位预览被手指拖离：宿主用原生 cancelDrag 回滚到亲本次拖动前布局并同步DOM（不保存）。 */
    onGridPreviewUndo?: () => void
  },
) {
  const engine = grid.engine
  const original = engine.moveNodeCheck
  let live = true
  let point: { x: number; y: number } | null = null
  let pending: { x: number; y: number; token: number; timer: number } | null = null
  let stackPreview: string | null = null
  let nativeLocked = false
  let restoring = false
  let lastLockedOpts = ''
  let pointerRevision = 0
  let nativeRevision = 0

  /** 锁定的预览不再属于手指当前区域：叠放清高亮，让位交宿主原生回滚；两种都可重新等待下一次停留。 */
  const releaseLockedPreview = () => {
    const kind = dwell.lockedKind()
    if (!kind) return false
    dwell.unlock()
    nativeLocked = false
    if (kind === 'stack') clearStack()
    else {
      const restore = callbacks.onGridPreviewUndo
      // 先离开当前原生 moveNodeCheck，再在微任务回滚，回滚期间的本机计算不重新进入停留。
      queueMicrotask(() => {
        if (!live || !restore) return
        restoring = true
        try { restore() } finally { restoring = false }
      })
    }
    return true
  }

  const cancelTimer = () => {
    if (pending) window.clearTimeout(pending.timer)
    pending = null
  }
  const clearStack = () => {
    if (stackPreview !== null) {
      stackPreview = null
      callbacks.onStackPreviewClear()
    }
  }
  const applyPoint = (p: { x: number; y: number } | null) => {
    if (!live) return
    point = p
    if (!p) return
    // 一次 pointermove 之后若引擎并未给出新的让位候选（移到空白/移走），作废旧的让位计时；
    // 同一区域 pointermove 伴随原生候选时保留计时，不因微小移动重置。
    const revision = ++pointerRevision
    queueMicrotask(() => {
      if (live && pointerRevision === revision && nativeRevision < revision && pending && dwell.currentKey()?.startsWith('grid:')) {
        cancelTimer()
        if (dwell.currentKey()?.startsWith('grid:')) dwell.move(null, performance.now())
      }
    })
    const cols = Math.max(1, grid.getColumn())
    const ratio = 12 / cols
    const cards = engine.nodes.flatMap((n) =>
      typeof n.id === 'string'
        ? [{ id: n.id, x: Math.round((n.x ?? 0) * ratio), y: n.y ?? 0, w: Math.max(1, Math.round((n.w ?? 1) * ratio)), h: n.h ?? 1 }]
        : [],
    )
    const target = findDropTarget(cards, String(dragged.id), grid.el.getBoundingClientRect(), grid.cellWidth(), PANEL_GRID_ROW_HEIGHT, cols, p)
    const n = typeof dragged.id === 'string' ? target?.id ? cards.find((c) => c.id === target.id) : null : null
    const isStackTarget = target?.zone === 'onto' && !!n && n.w === Math.round((dragged.w ?? 1) * ratio) && n.h === dragged.h
    // 叠放预览已锁：手指继续拖离该格，必须立即撤下高亮及其计时，不能只在抬手时恢复。
    if (dwell.lockedKind() === 'stack' && (target?.zone !== 'onto' || target.id !== stackPreview)) {
      releaseLockedPreview()
      if (dwell.currentKey()?.startsWith('stack:') === true) dwell.move(null, performance.now())
    }
    // 已锁定的让位预览后，手指不松直接跳到另一张同尺寸卡中心：这里先释放旧让位并回滚，
    // 不能等下一条原生 moveNodeCheck（mousemove 随后会把它当成新的 grid 候选而覆盖叠放计时）。
    if (dwell.lockedKind() === 'grid' && nativeLocked && isStackTarget) {
      releaseLockedPreview()
    }
    if (isStackTarget && n) {
      const zone: DwellZone = { key: `stack:${n.id}:onto`, kind: 'stack', targetId: n.id, zone: 'onto' }
        const effect = dwell.move(zone, performance.now())
      if (effect.kind === 'schedule') {
        cancelTimer()
        clearStack()
        const token = effect.token
        const timer = window.setTimeout(() => {
          if (!live || !pending || pending.token !== token || !dwell.confirm(token, performance.now())) return
          pending = null
          stackPreview = n.id
          // 不调用 original moveNodeCheck：被拖卡保持浮起；目标格展示叠放候选。
          callbacks.onStackPreview(n.id)
        }, effect.ms)
        pending = { x: p.x, y: p.y, token, timer }
      } else if (pending === null && stackPreview !== n.id) {
        clearStack()
      }
    } else {
      releaseLockedPreview()
      if (dwell.currentKey()?.startsWith('stack:') === true) dwell.move(null, performance.now())
      if (stackPreview !== null) clearStack()
    }
  }

  engine.moveNodeCheck = function gatedMoveNodeCheck(node: Node, opts: unknown) {
    if (restoring) return original.call(engine, node, opts)
    if (node === dragged) nativeRevision = ++pointerRevision
    if (!live || node !== dragged) return original.call(engine, node, opts)
    // 每次锁定只属于一次区域停留；移动改区后离开旧格必须重新计满 0.3s。
    // 还没进入锁定的让位候选：先看手指是否命中同尺寸中心；否则用原生候选格重新计时。
    if (point) {
      const pNow = point
      const cols = Math.max(1, grid.getColumn()), ratio = 12 / cols
      const cards = engine.nodes.flatMap((n) =>
        typeof n.id === 'string'
          ? [{ id: n.id, x: Math.round((n.x ?? 0) * ratio), y: n.y ?? 0, w: Math.max(1, Math.round((n.w ?? 1) * ratio)), h: n.h ?? 1 }]
          : [],
      )
      const target = findDropTarget(cards, String(dragged.id), grid.el.getBoundingClientRect(), grid.cellWidth(), PANEL_GRID_ROW_HEIGHT, cols, pNow)
      const other = target ? cards.find((c) => c.id === target.id) : null
      if (target?.zone === 'onto' && other && other.w === Math.round((dragged.w ?? 1) * ratio) && other.h === dragged.h) return false
    }
    const o = opts as { x?: number; y?: number }
    const zone: DwellZone = { key: `grid:${o.x ?? 0},${o.y ?? 0}`, kind: 'grid', targetId: '', zone: 'cell' }
    // 已让位预览：若引擎继续想把拖动格移到别处，不能沿旧预览悄悄重排；
    // 撤掉旧预览并向宿主请求回滚到拖动前，闲置同一候选不重复重置。
    if (dwell.lockedKind() === 'grid' && nativeLocked) {
      const nowKey = JSON.stringify(opts)
      if (nowKey === lastLockedOpts) return false
      releaseLockedPreview()
    }
    const effect = dwell.move(zone, performance.now())
    if (effect.kind !== 'schedule') return false
    cancelTimer()
    const token = effect.token
    const timer = window.setTimeout(() => {
      if (!live || !pending || pending.token !== token || !dwell.confirm(token, performance.now())) return
      if (dwell.lockedKind() !== 'grid') return
      pending = null
      callbacks.onGridAzul()
      nativeLocked = true
      lastLockedOpts = JSON.stringify(opts)
      original.call(engine, node, opts)
    }, effect.ms)
    pending = { x: o.x ?? 0, y: o.y ?? 0, token, timer }
    return false
  }

  // 拖动点是全局 pointer/touchmove；鼠标 pointer 坐标也由事件带。捕获时早于原生调用。
  const onMove = (e: Event) => {
    const t = e as PointerEvent
    if (typeof t.clientX === 'number' && typeof t.clientY === 'number') applyPoint({ x: t.clientX, y: t.clientY })
  }
  window.addEventListener('pointermove', onMove, true)

  return {
    updatePoint: (p: { x: number; y: number } | null) => applyPoint(p),
    dispose: () => {
      live = false
      cancelTimer()
      clearStack()
      engine.moveNodeCheck = original
      window.removeEventListener('pointermove', onMove, true)
    },
  }
}
