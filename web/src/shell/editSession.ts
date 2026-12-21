/**
 * 应用级「布局编辑会话」（模块小 store）：把 Android 顶栏卡片编辑 与 面板网格卡片编辑
 * 明确分成两个互斥的编辑域；任一编辑域活动时，另一域的卡片手势/点击不启动。
 *
 * 仅内存状态（不进 settings/DB）：`active: 'header' | 'panel' | null`。
 * 任何写操作先判断 active：另一个域 active 时调用无效，避免两边同时抢拖动/滚动。
 */
type EditDomain = 'header' | 'panel'
let active: EditDomain | null = null
const listeners = new Set<() => void>()
function emit() { for (const fn of listeners) fn() }

export function editSessionSnapshot(): EditDomain | null { return active }
export function subscribeEditSession(fn: () => void): () => void {
  listeners.add(fn)
  return () => { listeners.delete(fn) }
}
export function getServerEditSessionSnapshot(): EditDomain | null { return null }

/** 进入某域编辑。另一域正在编辑时返回 false（互斥），不会踢掉正在进行的编辑。 */
export function enterEditDomain(domain: EditDomain): boolean {
  if (active && active !== domain) return false
  if (active === domain) return true
  active = domain
  emit()
  return true
}
export function leaveEditDomain(domain: EditDomain): void {
  if (active !== domain) return
  active = null
  emit()
}
/** 顶栏/页签导航离开时强制离开顶栏编辑（页面卸载时用；不踢面板编辑）。 */
export function leaveHeaderEditingIfAny(): boolean {
  if (active !== 'header') return false
  active = null
  emit()
  return true
}
export function canEditDomain(domain: EditDomain): boolean {
  return active === null || active === domain
}
/** 给测试或卸载清理用（非 UI 环境）。 */
export function resetEditDomainForTest(): void {
  active = null
  emit()
}
