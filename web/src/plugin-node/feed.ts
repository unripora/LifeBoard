import type { PluginFeedItemDto } from '../bridge/types'

/** 单次最多渲染的条目数；超出直接截断，避免插件一次塞太多把详情页撑爆 */
export const FEED_MAX_ITEMS = 100

export interface FeedItemView {
  key: string
  title: string
  subtitle: string
  timeLabel: string
  thumbnail: string | null
  actionId: string | null
  payload: string
  /** 点击后直接打开沉浸页的站内位置；非空时优先于 actionId */
  launchRoute: string
}

const DATA_IMAGE = /^data:image\/(png|jpe?g|gif|webp|svg\+xml);/i

/**
 * 缩略图只接受 `https:` 与内联图片。
 *
 * 拒绝 `http:`（明文）与其它 scheme（`javascript:` / `file:` 等），
 * 规则与插件网页链路的白名单思路一致：宿主不替插件打开新的出网口。
 */
function safeThumbnail(raw: string | null | undefined): string | null {
  const value = (raw ?? '').trim()
  if (!value) return null
  if (DATA_IMAGE.test(value)) return value
  if (value.startsWith('https://')) return value
  return null
}

function timeLabel(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return ''
  const date = new Date(ms)
  const pad = (value: number) => (value < 10 ? `0${value}` : String(value))
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}`
}

/**
 * 把插件给的条目清洗成可渲染形态：丢弃空标题、限制数量、过滤不安全的缩略图。
 *
 * 纯函数，不依赖 React，便于单测覆盖。
 */
export function feedItemsOf(items: PluginFeedItemDto[] | null | undefined): FeedItemView[] {
  const out: FeedItemView[] = []
  for (const item of items ?? []) {
    const title = (item?.title ?? '').trim()
    const subtitle = (item?.subtitle ?? '').trim()
    if (!title && !subtitle) continue
    out.push({
      key: (item.id ?? '').trim() || String(out.length),
      title: title || subtitle,
      subtitle: title ? subtitle : '',
      timeLabel: timeLabel(item.timestamp),
      thumbnail: safeThumbnail(item.thumbnailUri),
      actionId: item.actionId ?? null,
      payload: item.payload ?? '',
      launchRoute: (item.launchRoute ?? '').trim(),
    })
    if (out.length >= FEED_MAX_ITEMS) break
  }
  return out
}
