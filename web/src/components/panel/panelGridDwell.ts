/**
 * 安卓「图标文件夹」式悬停判定（纯状态机，不读 DOM/React）：
 * 拖动中手指放在某张卡上，连续停留 0.3s 才锁定该落点；期间换到别的区域立即撤销；
 * 锁定之前抬手 → 什么也不改；锁定后再抬手 → 提交当前动作。
 * 锁定后同区停留不重复触发；锁定后移到另一区则取消旧候选并重新计时。
 */
export const DWELL_MS = 300
/**
 * 移出型容差：锁定后轻微移动/推到目标边缘，不应立刻取消预览。
 * 比较指针「在本段停留开始时」的触点；累计超过阈值才撤下并重新计时。
 * 同时按时间节流，真机一帧内出现的大量 move 不会越过容差。
 */
export const DWELL_HOLD_SLOP_PX = 16
export const DWELL_LOCKED_HOLD_MS = 900
/** 平移/让位后目标卡框跟着移动，滚动的视觉容差比叠放高一些；都是同区容差，不改变落点判定。 */
export const GRID_ZONE_SLOP_PX = 28

export type DwellKind = 'stack' | 'grid'
export interface DwellZone {
  key: string
  kind: DwellKind
  targetId: string
  zone: 'onto' | 'above' | 'below' | 'left' | 'right' | 'cell'
}

export type DwellEffect =
  | { kind: 'schedule'; token: number; ms: number }
  | { kind: 'cancel' }

export class HoverDwell {
  private candidateKey: string | null = null
  private candidateSince = 0
  private lockedKey: string | null = null
  /** 每次离开一个候选区域，永久作废那一段停留；再次进入即使 key 完全相同也必须重新计满。 */
  private visit = 0
  private generation = 0
  /** 最近一次确认锁定时的场景时间，用于限制后移动锁定有效时长（非落点计时）。 */
  private lockedSinceMs = 0

  reset(): DwellEffect {
    this.leaveZone()
    this.generation += 1
    return { kind: 'cancel' }
  }

  private leaveZone(): void {
    this.generation += 1
    this.candidateKey = null
    this.lockedKey = null
    this.visit += 1
  }

  /** 手指当前所在区域（null = 空白/非候选）。同一段停留内重复 move 同区不重置；离区必作废。 */
  move(zone: DwellZone | null, nowMs: number): DwellEffect {
    const key = zone ? zone.key : null
    if (key !== this.candidateKey) {
      // 区域变了（包括 A→B→A、移出空白/卡外、stack↔grid）：上一段计时/预览一律结束。
      this.leaveZone()
      if (key === null) return { kind: 'cancel' }
      this.candidateKey = key
      this.candidateSince = nowMs
      this.generation += 1
      return { kind: 'schedule', token: this.generation, ms: DWELL_MS }
    }
    // 同区继续悬停：保留已经积累的计时；不重复触发锁定或以新 token 覆盖。
    return { kind: 'cancel' }
  }

  /** 停在本候选区是否已满时长（用于 native drag gate，不依赖计时器尖峰）。 */
  hasHovered(nowMs: number): boolean {
    return this.candidateKey !== null && nowMs - this.candidateSince >= DWELL_MS
  }

  /** 收起当前已确认的预览；新落点仍需 move(newZone) 开启新的计时。 */
  unlock(): void {
    this.lockedKey = null
    this.candidateKey = null
    this.lockedSinceMs = 0
    this.generation += 1
  }

  /** 是否已锁定（手仍在原区）。 */
  get locked(): boolean {
    return this.lockedKey !== null
  }

  lockedKind(): DwellKind | null {
    if (this.lockedKey === null) return null
    return this.lockedKey.startsWith('stack:') ? 'stack' : 'grid'
  }

  currentKey(): string | null {
    return this.candidateKey
  }

  /** 计时器到点调用；只有相同 visit/token 的当前区域且已经过≥300ms 才能锁定一次。 */
  confirm(token: number, nowMs: number): boolean {
    if (token !== this.generation || this.candidateKey === null || nowMs - this.candidateSince < DWELL_MS) return false
    if (this.lockedKey === this.candidateKey) return true
    this.lockedKey = this.candidateKey
    this.lockedSinceMs = nowMs
    return true
  }

  /** 在锁定/候选上继续按住：不换落点、不重置计时。用于通知宿主允许原地微小抖动。 */
  keep(nowMs: number): DwellEffect {
    if (this.candidateKey === null) return { kind: 'cancel' }
    if (this.lockedKey !== null) this.lockedSinceMs = nowMs
    return { kind: 'schedule', token: this.generation, ms: 0 }
  }

  /** 真实拖动中间隔较长：有一次真实指针移动才刷新「离开时间」窗口，静止停着不会无限永久锁定。 */
  touchLocked(nowMs: number): void {
    if (this.lockedKey !== null) this.lockedSinceMs = nowMs
  }

  /**
   * 当前锁定的预览仍属于这处落点吗？只按不同手势比较（不累计每帧微小漂移）：
   * 没有明显离开且没有在屏幕另一头走太久 → 保持原布局/预览，避免按住时轻抖反复清空；
   * 真的一直向外拖动超过容差 → 马上释放，原布局恢复并由宿主在当前位置重新计时。
   */
  stays(zone: DwellZone, point: { x: number; y: number }, lockedAt: { x: number; y: number }, nowMs: number, releaseMs = DWELL_LOCKED_HOLD_MS): boolean {
    if (this.lockedKey === null) return false
    const slop = zone.kind === 'stack' ? DWELL_HOLD_SLOP_PX : GRID_ZONE_SLOP_PX
    const dx = point.x - lockedAt.x
    const dy = point.y - lockedAt.y
    if (Math.abs(dx) > slop || Math.abs(dy) > slop) return false
    return nowMs - this.lockedSinceMs <= releaseMs
  }
}
