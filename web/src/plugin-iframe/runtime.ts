/**
 * 注入到 iframe 里的引导脚本（M7）。
 *
 * 源码在 `runtime-source.js`，不在这里。原因是它有两个消费者：
 * - 本文件（srcdoc 模式下内联进 HTML）；
 * - `src-tauri/src/plugins/protocol.rs`（协议模式下作为 `/__lb/runtime.js` 外链返回）。
 * 用同一份源码 + 占位符替换，避免两套实现悄悄漂移。
 */
import { FRAME_CALL_TIMEOUT_MS } from './protocol'
import runtimeSource from './runtime-source.js?raw'

export const FRAME_RUNTIME = runtimeSource.replace(
  '__LB_TIMEOUT__',
  String(FRAME_CALL_TIMEOUT_MS),
)

/**
 * 把引导脚本插到页面最前面。
 *
 * 必须在插件自己的脚本之前执行，否则页面顶层的 `window.lifeboard.call`
 * 会先撞上 undefined。优先插在 `<head>` 开标签之后；没有 `<head>` 就插在
 * `<html>` 之后；都没有就直接前置。
 *
 * 协议模式不走这个函数——注入在 Rust 侧做（`protocol.rs::inject_runtime`），
 * 页面由 WebView 直接请求，宿主拿不到字符串。
 */
export function injectFrameRuntime(html: string, runtime: string = FRAME_RUNTIME): string {
  const tag = `<script>${runtime}</script>`
  const head = /<head[^>]*>/i.exec(html)
  if (head) {
    const index = head.index + head[0].length
    return `${html.slice(0, index)}${tag}${html.slice(index)}`
  }
  const root = /<html[^>]*>/i.exec(html)
  if (root) {
    const index = root.index + root[0].length
    return `${html.slice(0, index)}${tag}${html.slice(index)}`
  }
  return `${tag}${html}`
}
