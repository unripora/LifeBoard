import { useEffect, useRef } from 'react'
import type { CSSProperties } from 'react'
import * as echarts from 'echarts/core'
import { BarChart, HeatmapChart, LineChart, PieChart, ScatterChart } from 'echarts/charts'
import {
  GridComponent,
  LegendComponent,
  TitleComponent,
  TooltipComponent,
  VisualMapComponent,
} from 'echarts/components'
import { CanvasRenderer } from 'echarts/renderers'
import type { EChartsCoreOption } from 'echarts/core'

// 按需注册：只打进实际用到的图表与组件，避免把整包 echarts 拉进首屏
echarts.use([
  BarChart,
  HeatmapChart,
  LineChart,
  PieChart,
  ScatterChart,
  GridComponent,
  LegendComponent,
  TitleComponent,
  TooltipComponent,
  VisualMapComponent,
  CanvasRenderer,
])

/**
 * 高分屏渲染倍率上限。
 *
 * 画布像素面积随 dpr² 增长：2 倍屏比 1.5 倍多出约 78% 的像素与显存。
 * 页面上十几张图同时存在时，这点差距就是卡不卡的分界线。
 */
const MAX_DEVICE_PIXEL_RATIO = 1.5

/**
 * 懒加载图表容器。
 *
 * 三条约束都是为了「十几张图同屏但不炸内存」：
 * 1. 只有滚进视口才 init，不提前为看不见的卡片建画布；
 * 2. 滚出视口就 dispose，释放画布与内部缓存；
 * 3. 设备像素比封顶 1.5。
 *
 * 图表实例的生命周期跟着可见性走，option 更新则单独走 `setOption`，
 * 数据变化不会重建实例。
 */
export function EChart({
  option,
  className = 'lb-chart-box',
  style,
}: {
  option: EChartsCoreOption
  className?: string
  style?: CSSProperties
}) {
  const host = useRef<HTMLDivElement | null>(null)
  const chart = useRef<ReturnType<typeof echarts.init> | null>(null)
  const optionRef = useRef(option)
  optionRef.current = option

  useEffect(() => {
    const element = host.current
    if (!element) return

    let resizeObserver: ResizeObserver | null = null

    const mount = () => {
      if (chart.current) return
      const instance = echarts.init(element, undefined, {
        devicePixelRatio: Math.min(window.devicePixelRatio || 1, MAX_DEVICE_PIXEL_RATIO),
      })
      instance.setOption(optionRef.current)
      chart.current = instance
      // 卡片改宽、侧栏调宽都不会触发 window resize，用容器观察兜住
      resizeObserver = new ResizeObserver(() => instance.resize())
      resizeObserver.observe(element)
    }

    const unmount = () => {
      resizeObserver?.disconnect()
      resizeObserver = null
      chart.current?.dispose()
      chart.current = null
    }

    // 首次回调一定会触发一次，可见的卡片立即挂载，不可见的留到滚进来
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) mount()
          else unmount()
        }
      },
      // 提前一屏挂载，滚动时不会出现「白块跳成图」
      { rootMargin: '160px 0px' },
    )
    observer.observe(element)

    return () => {
      observer.disconnect()
      unmount()
    }
  }, [])

  useEffect(() => {
    // option 每次都是完整描述：notMerge 整体替换，避免换图表类型（如折线→饼图）
    // 后残留旧的坐标轴 / visualMap。本组件无 echarts.connect 联动与 dataZoom 等
    // 需跨更新保留的交互状态，整体替换只损失「同系列平滑过渡」动画，可接受。
    chart.current?.setOption(option, { notMerge: true })
  }, [option])

  return <div ref={host} className={className} style={style} />
}
