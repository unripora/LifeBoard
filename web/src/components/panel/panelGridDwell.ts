/**
 * 安卓「图标文件夹」式悬停判定（纯状态机，不读 DOM/React）：
 * 拖动中手指放在某张卡上，连续停留 0.3s 才锁定该落点；期间换到别的区域立即撤销；
 * 锁定之前抬手 → 什么也不改；锁定后再抬手 → 提交当前动作。
 * 锁定后同区停留不重复触发；锁定后移到另一区则取消旧候选并重新计时。
 */
export const DWELL_MS = 300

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
    return true
  }
}
