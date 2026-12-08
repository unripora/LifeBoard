import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { invoke, isTauri } from '@tauri-apps/api/core'
import { App } from './App'
import { bridge } from './bridge'
import './theme/theme.css'

/**
 * 页面侧错误落盘。
 *
 * 前端异常平时只进 DevTools 控制台：窗口白屏时用户看不到，事后也没留下痕迹。
 * 这里把手动上报、未捕获异常、未处理的 Promise 拒绝统一送到宿主，
 * 由 `shell_log` 写进同一个 ~/.lifeboard/shell.log，与 Rust 日志按时间对齐。
 * 浏览器调试（非 Tauri）时退回控制台，不报错。
 */
let logQueue: Promise<unknown> = Promise.resolve()

function reportToHost(level: 'INFO' | 'WARN' | 'ERROR', message: string) {
  if (!isTauri()) {
    if (level === 'INFO') console.info('[lifeboard]', message)
    else if (level === 'WARN') console.warn('[lifeboard]', message)
    else console.error('[lifeboard]', message)
    return
  }
  // 串行发送：IPC 是并发的，不排队会出现「首帧已渲染」排在「boot」前面
  logQueue = logQueue
    .then(() => invoke('shell_log', { level, message }))
    .catch(() => {
      // 上报通道本身失败就放弃：不能在错误处理里再抛错
    })
}

window.addEventListener('error', (event) => {
  reportToHost(
    'ERROR',
    `uncaught: ${event.message} @ ${event.filename}:${event.lineno}:${event.colno}`,
  )
})
window.addEventListener('unhandledrejection', (event) => {
  reportToHost('ERROR', `unhandled rejection: ${String(event.reason)}`)
})

// 消息里不再自带 `web:` 前缀：宿主统一加，避免出现 `web: web: ...`
reportToHost('INFO', `boot tauri=${isTauri()} hash=${location.hash || '(none)'}`)

// 主文档刷新/热更新不会自动撤销上次的 document-start 注册：启动后先清一次。
// 不支持该方法的端（老宿主/浏览器调试）会拒绝，忽略即可。
void bridge.call('surface.skin.clear', {}).catch(() => {})

const container = document.getElementById('root')
if (!container) throw new Error('找不到 #root 挂载点')

// 首帧前先落一个默认主题，避免设置异步读取期间闪一帧无样式；
// 读到真实偏好后由 `applyAppearance` 覆盖
document.documentElement.dataset.theme = window.matchMedia('(prefers-color-scheme: dark)').matches
  ? 'dark'
  : 'light'

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
)

// 首帧之后再说一句：能走到这里说明 React 挂载与 CSS 变量都已生效
setTimeout(() => reportToHost('INFO', '首帧已渲染'), 0)

