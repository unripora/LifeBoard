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
    /** 返回 false 表示该落点已由间隙预览接管，不能再让原生移动把邻卡推走。 */
    onGridAzul: () => boolean | void
    /** 同一落点再次计时前，先清上一目标的橙色叠放预览，不保留旧目标高亮。 */
    onPreviewClear?: () => void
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
  /** 当前锁定预览的指针落点；真实手指/鼠标的微小抖动都在容差内，保持原位不取消。 */
  let lockedAt: { x: number; y: number } | null = null
  /** 当前悬停的起点（本候选最近一轮 300ms 判定）。 */
  let candidateAt: { x: number; y: number } | null = null
  let pointerRevision = 0
  let nativeRevision = 0

  /** 锁定的预览不再属于手指当前区域：叠放清高亮，让位交宿主原生回滚；两种都可重新等待下一次停留。 */
  const releaseLockedPreview = () => {
    const kind = dwell.lockedKind()
    if (!kind) return false
    dwell.unlock()
    nativeLocked = false
    lockedAt = null
    candidateAt = null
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
    const now = performance.now()
    const lockedNow = dwell.lockedKind()
    const held = !!lockedAt && (lockedNow === 'stack' || (lockedNow === 'grid' && nativeLocked)) && dwell.stays(
      { key: lockedNow === 'stack' ? `stack:${stackPreview}:onto` : 'grid', kind: lockedNow ?? 'grid', targetId: stackPreview ?? '', zone: 'cell' },
      p, lockedAt, now,
    )
    // 锁定后容差内（轻微抖动、目标被挤动仍有被判锁定的指针余量）只保持预览，不因进入目标边缘/原生候选改动而撤掉。
    if (held) {
      dwell.touchLocked(now)
      return
    }
    // 超出容差 / 停顿时间超过允许窗口才真正撤下旧预览，接着按新落点重新计时。
    if (lockedNow) releaseLockedPreview()
    // 新的 pointermove 即将开始新的落点；清理本段定位参考，后面若进入候选重新记下起点。
    lockedAt = null
    // 没有锁定但正在等待同一张叠放卡时，允许指针在目标附近轻微抖动（从计时起点算16px内）：
    // 不重置候选；只有明显移动/换张才重新计300ms。不会把真正离开目标后仍等它到点。
    if (dwell.lockedKind() === null && dwell.currentKey()?.startsWith('stack:') && pending && candidateAt) {
      const candidateId = dwell.currentKey()!.split(':')[1]
      const near = dwell.stays({ key: dwell.currentKey()!, kind: 'stack', targetId: candidateId, zone: 'onto' }, p, candidateAt, now, 2000)
      if (near) { dwell.keep(now); return }
      cancelTimer()
      dwell.move(null, now)
    }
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
    // 锁定时微抖已由 inserted 容差处理；超出容差/有效时间后走到这里，直接按新落点决定并重计300ms。
    if (isStackTarget && n) {
      const zone: DwellZone = { key: `stack:${n.id}:onto`, kind: 'stack', targetId: n.id, zone: 'onto' }
        const effect = dwell.move(zone, performance.now())
      if (effect.kind === 'schedule') {
        cancelTimer()
        clearStack()
        callbacks.onPreviewClear?.()
        const token = effect.token
        const timer = window.setTimeout(() => {
          if (!live || !pending || pending.token !== token || !dwell.confirm(token, performance.now())) return
          pending = null
          stackPreview = n.id
          lockedAt = { x: p.x, y: p.y }
          dwell.keep(performance.now())
          // 不调用 original moveNodeCheck：被拖卡保持浮起；目标格展示叠放候选。
          callbacks.onStackPreview(n.id)
        }, effect.ms)
        candidateAt = { x: p.x, y: p.y }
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
    // 已锁定的让位/叠放预览在当前容差内：让 GridStack 的下一帧候选计算不能覆盖锁定状态或重新排走。
    if (point && lockedAt && dwell.lockedKind() !== null) {
      const now = performance.now()
      const lockedKind = dwell.lockedKind()!
      // 鼠标同一次 move 的 pointer 与 mousemove 会让原生 moveNodeCheck 进入这里；即使 pointer 坐标参考不同，
      // 不能因第二次广播同一点把刚锁好的300ms确认释放掉（比较的是屏幕像素，容差内/或同一原生移动事件）。
      if (dwell.stays(
        { key: lockedKind === 'stack' ? `stack:${stackPreview}:onto` : 'grid', kind: lockedKind, targetId: stackPreview ?? '', zone: 'cell' },
        point, lockedAt, now, 900,
      )) {
        dwell.touchLocked(now)
        if (lockedKind === 'grid') lastLockedOpts = JSON.stringify(opts)
        return false
      }
      // 锁定后的下一次 pointermove 会按坐标容差一致判定；计时/微动不因原生预计算提高提前释放风险。
      if (lockedKind === 'grid' || lockedKind === 'stack') return false
    }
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
      const applyNativeMove = callbacks.onGridAzul() !== false
      nativeLocked = true
      // 容差比较的单位是屏幕像素（pointer 的 clientX/Y），不是网格 o.x/o.y 列/行号！
      // 计时器到点时取当前指针像素位置，作为之后微抖保持预览的锚点；静止时不偏向中心。
      lockedAt = point ? { x: point.x, y: point.y } : null
      dwell.keep(performance.now())
      lastLockedOpts = JSON.stringify(opts)
      if (applyNativeMove) original.call(engine, node, opts)
    }, effect.ms)
    pending = { x: o.x ?? 0, y: o.y ?? 0, token, timer }
    return false
  }

  // 拖动点是全局 pointer/touchmove；鼠标 pointer 坐标也由事件带。捕获时早于原生调用。
  const onMove = (e: Event) => {
    const t = e as PointerEvent
    // Mouse path is already observed through mousemove below; avoid counting the same movement twice
    // in a single frame (second handler runs after the native moveNodeCheck advanced pointerRevision).
    if (t.pointerType === 'mouse') return
    if (typeof t.clientX === 'number' && typeof t.clientY === 'number') applyPoint({ x: t.clientX, y: t.clientY })
  }
  // 原生 GridStack 鼠标拖拽通过 document mousemove 跟手；同时监听它保证目标点被记录（移动端 touchmove 桥单独合成 mousemove）。
  const onMouseMove = (e: Event) => {
    const t = e as MouseEvent
    if (typeof t.clientX === 'number' && typeof t.clientY === 'number') applyPoint({ x: t.clientX, y: t.clientY })
  }
  window.addEventListener('pointermove', onMove, true)
  window.addEventListener('mousemove', onMouseMove, true)
  // 锁住让位后原生让位触发 pointerup 前会先把 target 设 locked，避免其它格后续 move 又在锁处覆盖原布局。
  // 锁上 dragstart 到此预览原位的所有同尺寸 target？不能：同尺寸仍需换位，仅阻止「已经锁定的预览让位」重排。
  // 上面 gatedMoveNodeCheck 已拦截所有 dragged move；保持无额外 engine hook。

  return {
    updatePoint: (p: { x: number; y: number } | null) => applyPoint(p),
    dispose: () => {
      live = false
      cancelTimer()
      clearStack()
      engine.moveNodeCheck = original
      window.removeEventListener('pointermove', onMove, true)
      window.removeEventListener('mousemove', onMouseMove, true)
    },
  }
}
