/**
 * 详情页「地址与测速」区块的展示逻辑。
 *
 * 只负责把配置、选择和最近测速结果变成节点，不发起请求、不改缓存。
 */

import { loadSelectionCache, readMode } from './config.js'
import { getLastManual } from './selection.js'

export function modeText() {
  return readMode().mode === 'fixed' ? '固定地址' : '自动选择'
}

/** 候选列表的一行式展示；手动测速后带上耗时与样本数 */
export function candidateText(cfg, selection) {
  const manual = getLastManual(cfg)
  const fixedUrl = readMode().fixedUrl
  return cfg.bases.map(function (base, index) {
    const marks = []
    if (base === fixedUrl) marks.push('固定')
    if (selection && base === selection.base) marks.push('当前')
    let status = '待测'
    if (manual) {
      const result = manual.results.filter(function (item) { return item.base === base })[0]
      if (result) {
        status = result.ok
          ? result.rtt + ' ms · ' + result.sampleCount + ' 个样本'
          : '失败：' + result.error
      }
    } else if (selection && base === selection.base && selection.rtt) {
      status = selection.rtt + ' ms'
    } else if (selection && base === selection.base) {
      status = '当前使用'
    }
    return (index + 1) + '. ' + base + (marks.length ? '（' + marks.join('·') + '）' : '') + ' · ' + status
  }).join('\n')
}

export function addressBlocks(cfg, selection) {
  const cache = loadSelectionCache(cfg.bases, cfg.pass)
  const manual = getLastManual(cfg)
  const entries = [
    { key: '模式', value: modeText() },
    { key: '当前地址', value: selection && selection.base ? selection.base : '—' },
  ]
  if (selection && selection.rtt) {
    entries.push({ key: '最近测速', value: selection.rtt + ' ms' })
  }
  if (cache && cache.checkedAt) {
    entries.push({ key: '测速缓存', value: '有效' })
  }
  if (manual) {
    entries.push({ key: '手动测速', value: manual.elapsed + ' ms（网络窗口）' })
  }
  const blocks = [
    {
      type: 'column',
      title: '地址与测速',
      children: [{ type: 'keyValue', entries: entries }],
    },
    { type: 'text', body: candidateText(cfg, selection), tone: 'MUTED' },
    {
      type: 'row',
      children: [
        { type: 'button', label: '测速', actionId: 'speed-test', primary: true },
        { type: 'button', label: '固定当前', actionId: 'fix-current' },
        { type: 'button', label: '改为自动', actionId: 'mode-auto' },
      ],
    },
  ]
  if (selection && selection.message) {
    blocks.push({ type: 'text', body: selection.message, tone: 'MUTED' })
  }
  return blocks
}
