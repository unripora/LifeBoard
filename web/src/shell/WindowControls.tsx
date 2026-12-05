import { useEffect, useState } from 'react'
import { invoke, isTauri } from '@tauri-apps/api/core'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { bridge } from '../bridge'
import { Icon } from '../components/Icon'

/**
 * 桌面窗口按钮（最小化 / 最大化 / 关闭）。
 *
 * 只有 Tauri 桌面壳渲染；Android 与浏览器调试不出现。
 * 关闭行为由设置 `web.window.close_action` 决定：
 * - `hide`：调用窗口 close，沿用「有托盘隐藏、无托盘退出」；
 * - `exit`：调用壳的 `app_exit` 直接退出。
 */
export function WindowControls() {
  const desktop = isTauri()
  const [maximized, setMaximized] = useState(false)

  useEffect(() => {
    if (!desktop) return
    let disposed = false
    let unlisten: (() => void) | undefined
    const win = getCurrentWindow()

    void win.isMaximized().then((value) => {
      if (!disposed) setMaximized(value)
    })
    void win
      .onResized(() => {
        void win.isMaximized().then((value) => {
          if (!disposed) setMaximized(value)
        })
      })
      .then((stop) => {
        if (disposed) stop()
        else unlisten = stop
      })
      .catch(() => undefined)

    return () => {
      disposed = true
      unlisten?.()
    }
  }, [desktop])

  if (!desktop) return null

  async function minimize() {
    try {
      await getCurrentWindow().minimize()
    } catch {
      // 窗口已销毁或权限缺失时静默忽略
    }
  }

  async function toggleMaximize() {
    try {
      await getCurrentWindow().toggleMaximize()
    } catch {
      // 同上
    }
  }

  async function close() {
    let action = 'hide'
    try {
      action = (await bridge.call('settings.get', { key: 'web.window.close_action' })) ?? 'hide'
    } catch {
      // 读不到设置按默认「隐藏到托盘」处理
    }
    try {
      if (action === 'exit') {
        await invoke('app_exit')
      } else {
        await getCurrentWindow().close()
      }
    } catch {
      // 关闭失败不弹窗；用户仍可用系统快捷键
    }
  }

  return (
    <div className="lb-window-controls" aria-label="窗口控制">
      <button
        type="button"
        className="lb-window-btn"
        onClick={() => void minimize()}
        title="最小化"
        aria-label="最小化"
      >
        <Icon name="win-minimize" size={14} />
      </button>
      <button
        type="button"
        className="lb-window-btn"
        onClick={() => void toggleMaximize()}
        title={maximized ? '还原' : '最大化'}
        aria-label={maximized ? '还原窗口' : '最大化窗口'}
      >
        <Icon name={maximized ? 'win-restore' : 'win-maximize'} size={13} />
      </button>
      <button
        type="button"
        className="lb-window-btn lb-window-btn-close"
        onClick={() => void close()}
        title="关闭"
        aria-label="关闭窗口"
      >
        <Icon name="win-close" size={14} />
      </button>
    </div>
  )
}
