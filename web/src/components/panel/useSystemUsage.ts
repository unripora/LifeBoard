import { useCallback, useEffect, useRef, useState } from 'react'
import { bridge } from '../../bridge'
import type { SystemTrimResultDto, SystemUsageDto } from '../../bridge/types'

/**
 * 自身资源采样。
 *
 * 轮询 `system.usage`，页面隐藏时暂停；多个调用点各自计时即可，
 * 一次采样是内存读取，开销远小于渲染。
 */
export function useSystemUsage(intervalMs: number) {
  const [usage, setUsage] = useState<SystemUsageDto | null>(null)
  const [trimming, setTrimming] = useState(false)
  const alive = useRef(true)

  const refresh = useCallback(async () => {
    try {
      const next = await bridge.call('system.usage', undefined)
      if (alive.current) setUsage(next)
    } catch {
      // 采集失败保留上一次读数，不弹错误打断用户
    }
  }, [])

  useEffect(() => {
    alive.current = true
    void refresh()
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refresh()
    }, intervalMs)
    function onVisible() {
      if (document.visibilityState === 'visible') void refresh()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      alive.current = false
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [intervalMs, refresh])

  const trim = useCallback(async (): Promise<SystemTrimResultDto> => {
    setTrimming(true)
    try {
      const result = await bridge.call('system.trim', undefined)
      await refresh()
      return result
    } finally {
      setTrimming(false)
    }
  }, [refresh])

  return { usage, trimming, trim, refresh }
}
