import { isTauri } from '@tauri-apps/api/core'

/** 当前是否运行在 Tauri 桌面壳 */
export function hasDesktopShell(): boolean {
  try {
    return isTauri()
  } catch {
    return false
  }
}
