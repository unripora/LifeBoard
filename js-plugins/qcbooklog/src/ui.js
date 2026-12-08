/**
 * QCBookLog 的界面与交互：详情节点、登录表单、顶栏卡片与动作。
 *
 * M2 在这里增加「地址与测速」区块：候选、当前项、耗时/样本数、模式、
 * 固定项以及手动测速按钮。具体选优逻辑在 selection.js，不在 UI 里重复实现。
 */

import {
  loadConfig,
  readMode,
  parseBaseInput,
  saveConfig,
  clearSelection,
  revisionOf,
  describe,
  SLOT_BASES,
  SLOT_PASS,
  DEFAULT_BASE,
  MAX_BASES,
} from './config.js'
import { requestApi, probeOnce, resetAuth } from './api.js'
import {
  selectBase,
  manualTest,
  noteBusinessFailure,
  invalidateSelection,
  rememberProbe,
} from './selection.js'
import { buildDetailBlocks, dateStr } from './detail-blocks.js'
import { addressBlocks } from './status.js'
import {
  ACTION_REFRESH,
  ACTION_SCAN_ADD,
  ACTION_DELETE_BOOK,
  ACTION_SPEED_TEST,
  ACTION_FIX_CURRENT,
  ACTION_MODE_AUTO,
} from './actions.js'

const READER_ID = 0

// ---------- 详情页 ----------

export async function detailUi() {
  const cfg = loadConfig()
  if (!cfg.ok) {
    return [
      {
        type: 'text',
        title: '先配置后端地址与口令',
        body:
          cfg.reason + '。\n回到插件列表页，点「图书管理」的登录，填入电脑端 QCBookLog 的地址' +
          '（1–5 个，用英文分号分隔）和 8 位访问口令。手机需要与电脑在同一网络内。',
      },
      {
        type: 'row',
        children: [{ type: 'button', label: '重试', actionId: ACTION_REFRESH, primary: true }],
      },
    ]
  }

  let selection = null
  try {
    selection = await selectBase(cfg)
  } catch (error) {
    selection = { base: cfg.bases[0], source: 'error', message: describe(error) }
  }
  const base = selection.base || cfg.bases[0]

  try {
    const countRes = await requestApi(base, cfg.pass, '/api/books/count')
    const summaryRes = await requestApi(base, cfg.pass, '/api/reading/stats/summary?readerId=' + READER_ID)
    const addedRes = await requestApi(
      base, cfg.pass,
      '/api/books?page=1&pageSize=6&sortBy=timestamp&sortOrder=DESC&readerId=' + READER_ID
    )
    const recentRes = await requestApi(
      base, cfg.pass,
      '/api/books?page=1&pageSize=40&sortBy=last_modified&sortOrder=DESC&readerId=' + READER_ID
    )
    const dailyRes = await requestApi(
      base, cfg.pass,
      '/api/reading/stats/daily?readerId=' + READER_ID +
        '&startDate=' + dateStr(-6) + '&endDate=' + dateStr(0)
    )
    return buildDetailBlocks(countRes, summaryRes, addedRes, recentRes, dailyRes, cfg, selection)
  } catch (error) {
    ctx.log.w('qcbooklog: 拉取数据失败 ' + describe(error))
    // 业务请求失败：自动模式下触发一次合并重测，供后续请求/下次进入使用
    try {
      await noteBusinessFailure(cfg)
    } catch (ignored) {
      // 重测失败不覆盖原始错误
    }
    return [
      {
        type: 'text',
        title: '无法连接 QCBookLog',
        body:
          '请确认电脑端服务已启动、手机与电脑在同一网络，且访问口令正确。\n' +
          '当前地址：' + base + '\n原因：' + describe(error),
      },
      {
        type: 'row',
        children: [
          { type: 'button', label: '重试', actionId: ACTION_REFRESH, primary: true },
          { type: 'button', label: '打开书架', launch: 'surface' },
        ],
      },
    ].concat(addressBlocks(cfg, selection))
  }
}

// ---------- 动作 ----------

export async function onAction(actionId, value) {
  const cfg = loadConfig()
  if (!cfg.ok) {
    return { type: 'showMessage', text: '请先在插件列表页填写后端地址与访问口令' }
  }

  try {
    if (actionId === ACTION_REFRESH) {
      return await refreshUi()
    }
    if (actionId === ACTION_SPEED_TEST) {
      const result = await manualTest(cfg)
      ctx.log.i('qcbooklog: 手动测速完成，网络窗口 ' + result.elapsed + 'ms')
      return await refreshUi()
    }
    if (actionId === ACTION_FIX_CURRENT) {
      const current = await selectBase(cfg, { allowProbe: false })
      if (!current.base) return { type: 'showMessage', text: '还没有可用地址，无法固定' }
      saveConfig(cfg.bases, cfg.pass, 'fixed', current.base)
      resetAuth()
      return await refreshUi()
    }
    if (actionId === ACTION_MODE_AUTO) {
      saveConfig(cfg.bases, cfg.pass, 'auto', '')
      resetAuth()
      return await refreshUi()
    }

    const selected = await selectBase(cfg)
    const base = selected.base || cfg.bases[0]
    if (actionId === ACTION_SCAN_ADD) {
      const result = await scanAndAdd(cfg, base)
      if (result && result.type === 'refreshUi') invalidateSelection(cfg)
      return result
    }
    if (actionId === ACTION_DELETE_BOOK) {
      const result = await deleteBook(cfg, base, value)
      if (result && result.type === 'refreshUi') invalidateSelection(cfg)
      return result
    }
    return { type: 'noop' }
  } catch (error) {
    ctx.log.e('qcbooklog onAction(' + actionId + ') 失败: ' + describe(error))
    return { type: 'showMessage', text: '操作失败：' + describe(error) }
  }
}

/** 重绘：把最新节点树带回，宿主不会先闪一下旧内容 */
async function refreshUi() {
  const root = await detailUi()
  return { type: 'refreshUi', nodes: root }
}

async function scanAndAdd(cfg, base) {
  if (typeof ctx.barcode === 'undefined' || !ctx.barcode || typeof ctx.barcode.scan !== 'function') {
    return { type: 'showMessage', text: '当前平台不支持扫码，请改用网页端添加书籍' }
  }

  let code = null
  try {
    // 扫码要等用户对准条码，宿主侧是异步 Promise，必须 await
    code = await ctx.barcode.scan(false)
  } catch (error) {
    return { type: 'showMessage', text: '扫码失败：' + describe(error) }
  }
  if (!code) return { type: 'noop' }

  const isbn = String(code).replace(/[^0-9Xx]/g, '')
  if (!isbn) {
    return { type: 'showMessage', text: '扫到的内容不是 ISBN：' + String(code).slice(0, 40) }
  }

  const info = await lookupIsbn(cfg, base, isbn)
  await requestApi(base, cfg.pass, '/api/books', {
    method: 'POST',
    body: {
      isbn: isbn,
      title: info.title || 'ISBN ' + isbn,
      author: info.author || '未知作者',
      publisher: info.publisher || '',
      publishYear: info.publishYear,
    },
  })
  ctx.log.i('qcbooklog: 已添加 ISBN ' + isbn)
  return await refreshUi()
}

/** 尽量补上书名作者；查不到就用 ISBN 兜底，不让入库失败 */
async function lookupIsbn(cfg, base, isbn) {
  try {
    const payload = await requestApi(base, cfg.pass, '/api/isbn-work/isbn/' + encodeURIComponent(isbn))
    const data = (payload && payload.data) || payload || {}
    const book = data.book || data
    const rawAuthors = book.authors || book.author
    return {
      title: String(book.title || '').trim(),
      author: Array.isArray(rawAuthors) ? rawAuthors.join(' / ') : String(rawAuthors || '').trim(),
      publisher: String(book.publisher || '').trim(),
      publishYear: book.publishYear || book.publish_year || undefined,
    }
  } catch (error) {
    ctx.log.i('qcbooklog: ISBN ' + isbn + ' 查不到书目信息，按 ISBN 入库')
    return { title: '', author: '', publisher: '' }
  }
}

async function deleteBook(cfg, base, value) {
  const id = parseInt(String(value || ''), 10)
  if (!isFinite(id) || id <= 0) {
    return { type: 'showMessage', text: '这条记录缺少书籍编号，无法删除' }
  }
  await requestApi(base, cfg.pass, '/api/books/' + id, { method: 'DELETE' })
  return await refreshUi()
}

// ---------- 生命周期 ----------

export async function authState() {
  const cfg = loadConfig()
  if (!cfg.ok) {
    return { state: 'loggedOut', accountName: '', message: cfg.reason }
  }
  const selected = await selectBase(cfg, { allowProbe: false })
  const extra = cfg.bases.length > 1 ? '（共 ' + cfg.bases.length + ' 个地址）' : ''
  return { state: 'loggedIn', accountName: (selected.base || cfg.bases[0]) + extra }
}

export async function login(inputs, options) {
  const form = inputs || {}
  const intent = (options && options.intent) || 'submit'
  const baseText = String(form[SLOT_BASES] || '').trim()
  const pass = String(form[SLOT_PASS] || '').trim()

  // 首次打开、用户点「重新输入」：一律先出空表单
  if (intent === 'restart') return needForm('', '')
  if (!pass) {
    return needForm('地址与口令都不能为空', baseText)
  }

  // 明确保存空列表 → 恢复插件默认地址；否则逐项校验
  const parsed = baseText ? parseBaseInput(baseText) : { urls: [DEFAULT_BASE], errors: [] }
  if (parsed.errors.length) {
    return needForm('地址有问题：' + parsed.errors.join('；'), baseText)
  }
  if (!parsed.urls.length) {
    return needForm('至少需要 1 个有效地址', baseText)
  }

  const currentMode = readMode()
  if (currentMode.mode === 'fixed') {
    if (!currentMode.fixedUrl) {
      return needForm('当前是固定地址模式，请先固定一个地址或改为自动选择', baseText)
    }
    if (parsed.urls.indexOf(currentMode.fixedUrl) < 0) {
      return needForm('固定地址 ' + currentMode.fixedUrl + ' 不在新列表中，请改为自动选择或重新固定', baseText)
    }
  }

  const revision = revisionOf(parsed.urls, pass)
  const probes = await Promise.all(parsed.urls.map(async function (base) {
    try {
      const rtt = await probeOnce(base, pass, 3000)
      return { base: base, ok: true, rtt: rtt }
    } catch (error) {
      return { base: base, ok: false, error: describe(error) }
    }
  }))
  const usable = currentMode.mode === 'fixed'
    ? probes.filter(function (item) { return item.ok && item.base === currentMode.fixedUrl })
    : probes.filter(function (item) { return item.ok })

  if (!usable.length) {
    const detail = probes.map(function (item) {
      return item.base + '：' + (item.ok ? '可用' : item.error)
    }).join('\n')
    return needForm('连接失败：\n' + detail, baseText)
  }

  const failed = probes.filter(function (item) { return !item.ok })
  if (failed.length) {
    ctx.log.w('qcbooklog: 以下地址未通过校验，已保留配置内：' +
      failed.map(function (item) { return item.base + '（' + item.error + '）' }).join('；'))
  }

  saveConfig(parsed.urls, pass, currentMode.mode, currentMode.fixedUrl)
  // 自动模式：刚探测出的可用地址直接记为有效缓存，避免详情页再白探一轮
  if (currentMode.mode !== 'fixed') {
    rememberProbe({ bases: parsed.urls, pass: pass, revision: revision }, probes)
  }
  resetAuth()
  ctx.log.i('qcbooklog: 已保存 ' + parsed.urls.length + ' 个地址，模式 ' + currentMode.mode +
    '，可用 ' + usable.length + ' 个（配置 ' + revision + '）')
  return { type: 'success' }
}

/** 登录表单：两个字段与 manifest 的 credentialSpec 对应 */
function needForm(message, baseValue) {
  return {
    type: 'needInput',
    prompt: message ? '连接 QCBookLog · ' + message : '连接电脑上的 QCBookLog',
    fields: [
      {
        name: SLOT_BASES,
        displayName: '后端地址',
        secret: false,
        hint:
          '可填 1–' + MAX_BASES + ' 个，用英文分号分隔，如 ' +
          'http://192.168.1.10:3000;http://192.168.1.11:3000。' +
          '默认 ' + DEFAULT_BASE + '；Android 请填电脑的局域网地址' +
          (baseValue ? '（当前：' + baseValue + '）' : ''),
      },
      {
        name: SLOT_PASS,
        displayName: '访问口令',
        secret: true,
        hint: '电脑端显示的大写 8 位口令',
      },
    ],
  }
}

export async function logout() {
  ctx.credentials.clear()
  clearSelection()
  resetAuth()
  return { type: 'showMessage', text: '已清除 QCBookLog 配置' }
}

export async function fetch() {
  // 数据全部在详情页按需拉取，不参与宿主的每日指标采集
  return { status: 'empty', reason: '图书数据由 QCBookLog 直连读取' }
}

export async function health() {
  const cfg = loadConfig()
  if (!cfg.ok) return { status: 'unavailable', message: cfg.reason }
  try {
    const selected = await selectBase(cfg, { budgetMs: 1800 })
    const usable = ['single', 'cache', 'probe', 'fixed'].indexOf(selected.source) >= 0
    if (!usable) {
      return { status: 'unavailable', message: selected.message || '地址暂不可用' }
    }
    return {
      status: 'healthy',
      message: selected.rtt ? selected.base + ' · ' + selected.rtt + ' ms' : selected.base,
    }
  } catch (error) {
    return { status: 'unavailable', message: describe(error) }
  }
}

// ---------- 顶栏 / 通知卡片 ----------

export async function headerUi() {
  const cfg = loadConfig()
  if (!cfg.ok) return []
  // 入口卡不依赖数据接口：网页能打开就先给入口，计数失败只影响第一张卡
  const openCard = {
    id: 'open-shelf',
    title: '打开书架',
    icon: 'book',
    value: '书架',
    caption: 'QCBookLog',
    tone: 'PRIMARY',
    launch: 'surface',
  }
  try {
    const selected = await selectBase(cfg, { allowProbe: false })
    const base = selected.base || cfg.bases[0]
    const res = await requestApi(base, cfg.pass, '/api/books/count')
    const count = Number(res && res.count) || 0
    return [
      {
        id: 'book-count',
        title: '藏书数量',
        icon: 'book',
        value: String(count),
        caption: '本',
        tone: 'DEFAULT',
      },
      openCard,
    ]
  } catch (error) {
    ctx.log.w('qcbooklog: 读取顶栏卡片失败 ' + describe(error))
    return [openCard]
  }
}

// ---------- 沉浸页地址 ----------

/**
 * 沉浸页地址（M1 + M2）。
 *
 * 只有进入全屏页面时宿主才调用；先按当前模式与缓存选地址，
 * 缓存过期时在 budgetMs 内做一次快速探测。预算不足时只读缓存/降级，
 * 不在这里硬等，宿主仍受 2500ms 硬截止。
 */
export async function webPage(options) {
  const cfg = loadConfig()
  if (!cfg.ok) return null
  const budget = Number(options && options.budgetMs)
  if (Number.isFinite(budget) && budget <= 0) return null
  const selected = await selectBase(cfg, {
    budgetMs: Number.isFinite(budget) ? budget : 0,
  })
  return selected.base ? { external: selected.base } : null
}
