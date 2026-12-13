/**
 * 详情页数据节点渲染（纯展示）。
 *
 * 输入是 QCBookLog 接口返回，输出是宿主节点树；不发起请求、不读写配置。
 * 「地址与测速」区块由 status.js 提供，保持地址逻辑与业务展示分离。
 */

import { addressBlocks } from './status.js'
import {
  ACTION_REFRESH,
  ACTION_SCAN_ADD,
  ACTION_DELETE_BOOK,
} from './actions.js'

export function dateStr(offsetDays) {
  const d = new Date()
  d.setDate(d.getDate() + offsetDays)
  const mm = ('0' + (d.getMonth() + 1)).slice(-2)
  const dd = ('0' + d.getDate()).slice(-2)
  return d.getFullYear() + '-' + mm + '-' + dd
}

function formatMinutes(total) {
  const minutes = Math.round(Number(total) || 0)
  if (minutes <= 0) return '0 分钟'
  const h = Math.floor(minutes / 60)
  const m = minutes % 60
  return h > 0 ? h + ' 小时 ' + m + ' 分' : m + ' 分钟'
}

function shortDate(value) {
  const text = String(value || '')
  return text.length >= 10 ? text.slice(5, 10) : text
}

function authorOf(book) {
  if (!book) return ''
  const raw = book.author || book.authors
  if (Array.isArray(raw)) return raw.join(' / ')
  return String(raw || '')
}

export function buildDetailBlocks(countRes, summaryRes, addedRes, recentRes, dailyRes, cfg, selection) {
  const totalBooks = Number(countRes && countRes.count) || 0
  const summary = (summaryRes && summaryRes.data) || {}
  const added = (addedRes && addedRes.list) || []
  const recent = pickRecentlyRead((recentRes && recentRes.list) || [])
  const daily = (dailyRes && dailyRes.data) || []

  const blocks = [
    {
      type: 'row',
      children: [
        { type: 'button', label: '扫码添加', actionId: ACTION_SCAN_ADD, primary: true },
        { type: 'button', label: '刷新', actionId: ACTION_REFRESH },
        // 沉浸页直接铺 QCBookLog 自己的 Web 界面；地址由运行时选出。
        { type: 'button', label: '打开书架', launch: 'surface' },
      ],
    },
  ].concat(addressBlocks(cfg, selection))

  // 1) 总览数字
  // card 与 widget 必须同时给：widget 决定卡片能进「添加卡片」列表，card 决定页签名下是否画边框
  blocks.push({
    type: 'column',
    title: '阅读总览',
    card: true,
    widget: { id: 'overview', title: '阅读总览', size: 'large' },
    children: [
      {
        type: 'keyValue',
        entries: [
          { key: '在库书籍', value: totalBooks + ' 本' },
          { key: '累计阅读', value: formatMinutes(summary.totalTime), tone: 'OK' },
          { key: '读过的书', value: (Number(summary.totalBooks) || 0) + ' 本' },
          { key: '最近阅读', value: summary.latestReadDate ? String(summary.latestReadDate).slice(0, 10) : '暂无记录' },
        ],
      },
    ],
  })

  // 2) 阅读趋势
  blocks.push({
    type: 'chart',
    title: '近 7 天阅读时长',
    card: true,
    widget: { id: 'reading-trend', title: '阅读趋势', size: 'large' },
    chart: {
      kind: 'bar',
      bars: fillDaily(daily).map(function (item) {
        return { label: shortDate(item.stat_date), value: Math.round(Number(item.total_time) || 0) }
      }),
      unit: ' 分钟',
      highlightIndex: 6,
    },
  })

  // 3) 近期添加
  blocks.push({
    type: 'column',
    title: '近期添加',
    card: true,
    widget: { id: 'recent-added', title: '近期添加', size: 'large' },
    children: [
      listBlock(added, '还没有新书', function (book) {
        const date = String(book.timestamp || book.createTime || '').slice(0, 10)
        return {
          body: '《' + (book.title || '未命名') + '》\n' + (authorOf(book) || '未知作者') + ' · ' + date,
          id: book.id,
        }
      }),
    ],
  })

  // 4) 近期阅读
  blocks.push({
    type: 'column',
    title: '近期阅读',
    card: true,
    widget: { id: 'recent-reading', title: '近期阅读', size: 'large' },
    children: [
      listBlock(recent, '最近还没有阅读记录', function (book) {
        const date = String(book.last_read_date || '').slice(0, 10)
        const progress =
          book.read_pages !== undefined && book.read_pages !== null
            ? '已读 ' + book.read_pages + ' 页'
            : formatMinutes(book.total_reading_time || 0)
        return {
          body: '《' + (book.title || '未命名') + '》\n' + (authorOf(book) || '未知作者') + ' · ' + progress + (date ? ' · ' + date : ''),
          id: book.id,
        }
      }),
    ],
  })

  return blocks
}

/** 把 7 天窗口补齐成固定 7 根柱子，缺失的日期补 0 */
function fillDaily(daily) {
  const byDate = {}
  daily.forEach(function (item) {
    if (item && item.stat_date) byDate[String(item.stat_date).slice(0, 10)] = item
  })
  const out = []
  for (let i = -6; i <= 0; i += 1) {
    const key = dateStr(i)
    out.push(byDate[key] || { stat_date: key, total_time: 0 })
  }
  return out
}

/** 只保留真正读过的书，按最近阅读时间倒序，取前 6 本 */
function pickRecentlyRead(books) {
  return books
    .filter(function (book) {
      return book && book.last_read_date
    })
    .sort(function (a, b) {
      return String(b.last_read_date).localeCompare(String(a.last_read_date))
    })
    .slice(0, 6)
}

function listBlock(books, emptyHint, toRow) {
  if (!books || books.length === 0) {
    return { type: 'text', body: emptyHint, tone: 'MUTED' }
  }
  return {
    type: 'list',
    separator: true,
    dense: true,
    items: books.map(function (book) {
      const row = toRow(book)
      return [
        { type: 'text', body: row.body },
        {
          type: 'button',
          label: '删除',
          actionId: ACTION_DELETE_BOOK,
          payload: String(row.id === undefined ? '' : row.id),
        },
      ]
    }),
  }
}
