/**
 * 内置页签的默认图标名。
 *
 * 导航栏与「页签管理」弹窗都要用：没有这项兜底，内置页签在弹窗里
 * 会回退成名称首字，与导航栏显示的图标不一致。
 */
export function defaultTabIcon(route: string | null): string | null {
  switch (route) {
    case 'panel':
    case 'rules':
    case 'trend':
    case 'metrics':
    case 'remind':
    case 'notice':
    case 'plugin':
    case 'debug':
    case 'settings':
      return `builtin:${route}`
    // 任务编排没有专属字形，复用日历图标（语义最接近「按时间执行」）
    case 'tasks':
      return 'builtin:calendar'
    default:
      return null
  }
}
