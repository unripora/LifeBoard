import { Icon } from '../components/Icon'
import { TopbarCards } from './TopbarCards'
import { WindowControls } from './WindowControls'

export type ShellPlatform = 'desktop' | 'android' | 'web'

/**
 * 自绘顶栏，**只由桌面壳（Tauri）托管**。
 *
 * - 桌面：全宽置顶，空白区可拖动窗口，右侧是窗口三按钮；
 * - Android：不渲染，页签条在顶部，插件卡片走常驻通知；
 * - 浏览器 / Docker 等 Web 宿主：不渲染，header 由宿主自己绘制，
 *   避免与宿主的页面外框重复。
 *
 * 双击最大化交给 `data-tauri-drag-region` 处理：Tauri 的拖拽区脚本自己会在
 * 第二次按下时切换最大化。这里**不再**额外绑 onDoubleClick ——
 * 两边都处理会让同一次双击切换两次，窗口刚最大化又弹回去。
 */
export function TopBar({ platform }: { platform: ShellPlatform }) {
  if (platform !== 'desktop') return null

  return (
    <header
      className="lb-topbar"
      data-tauri-drag-region=""
    >
      <div className="lb-topbar-brand" aria-hidden="true">
        <Icon name="logo" size={18} />
        <span>LifeBoard</span>
      </div>
      <TopbarCards />
      <div className="lb-topbar-spacer" data-tauri-drag-region="" />
      <WindowControls />
    </header>
  )
}
