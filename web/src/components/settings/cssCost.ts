/**
 * 自定义样式离屏开销估算。
 *
 * 浏览器没有查询 GPU 内存的 API，这里按「会被提升为合成层 / 需要离屏纹理」
 * 的常见属性，结合元素实际尺寸与 DPR 估算纹理字节数。
 * 结果只用于比较不同写法的量级，不是真实显存占用。
 *
 * 口径：遍历传入容器的全部可见元素（通常传 document.body），包含宿主默认样式。
 * - `backdrop-filter` / `filter`：计入纹理字节；
 * - `box-shadow` / `opacity < 1` / `will-change`：只计层数（尺寸无法脱离内容确定）。
 */

export interface CssCostEstimate {
  /** 估算的离屏 / 合成层总数 */
  layers: number
  /** 滤镜类（backdrop/filter）估算纹理字节数 */
  bytes: number
  backdropLayers: number
  filterLayers: number
  shadowLayers: number
  opacityLayers: number
  willChangeLayers: number
}

/** 元素上限：防止超大页面把设置页拖卡 */
const MAX_ELEMENTS = 4000
const MAX_DPR = 2

function parseBlurRadius(filter: string): number {
  const match = filter.match(/blur\(\s*([\d.]+)px\s*\)/)
  return match ? Number(match[1]) || 0 : 0
}

export function estimateCssCost(root: HTMLElement): CssCostEstimate {
  const dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR)
  const bytesPerPixel = dpr * dpr * 4
  let layers = 0
  let bytes = 0
  let backdropLayers = 0
  let filterLayers = 0
  let shadowLayers = 0
  let opacityLayers = 0
  let willChangeLayers = 0

  const elements = Array.from(root.querySelectorAll<HTMLElement>('*')).slice(0, MAX_ELEMENTS)

  for (const element of elements) {
    const rect = element.getBoundingClientRect()
    if (rect.width < 1 || rect.height < 1) continue
    const style = getComputedStyle(element)
    if (style.display === 'none' || style.visibility === 'hidden') continue

    const backdrop = style.backdropFilter
    if (backdrop && backdrop !== 'none') {
      layers += 1
      backdropLayers += 1
      bytes += rect.width * rect.height * bytesPerPixel
    }

    const filter = style.filter
    if (filter && filter !== 'none') {
      const radius = parseBlurRadius(filter)
      const size =
        radius > 0
          ? (rect.width + radius * 2) * (rect.height + radius * 2) * bytesPerPixel
          : rect.width * rect.height * bytesPerPixel
      layers += 1
      filterLayers += 1
      bytes += size
    }

    if (style.boxShadow && style.boxShadow !== 'none') {
      layers += 1
      shadowLayers += 1
    }

    if (Number(style.opacity) < 0.99) {
      layers += 1
      opacityLayers += 1
    }

    const willChange = style.willChange
    if (willChange && /transform|filter|opacity/.test(willChange)) {
      layers += 1
      willChangeLayers += 1
    }
  }

  return {
    layers,
    bytes,
    backdropLayers,
    filterLayers,
    shadowLayers,
    opacityLayers,
    willChangeLayers,
  }
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)}MB`
  if (bytes >= 1024) return `${Math.round(bytes / 1024)}KB`
  return `${Math.round(bytes)}B`
}
