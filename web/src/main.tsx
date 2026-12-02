import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import './theme/theme.css'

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
