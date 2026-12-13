/**
 * 运行环境探测（只读 window，不依赖 Shell，避免循环引用）。
 *
 * Android 壳会往主文档注入 `lifeboardNative` 通道；iframe 与外部页面拿不到它，
 * 所以这个判断只在宿主主文档里成立，正好对应「由宿主开原生容器」的位置。
 */
export function hasAndroidShell(): boolean {
  if (typeof window === 'undefined') return false
  return (window as Window & { lifeboardNative?: unknown }).lifeboardNative != null
}
