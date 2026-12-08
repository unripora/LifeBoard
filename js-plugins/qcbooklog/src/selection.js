/**
 * 候选地址选优、两档测速与失败冷却（M2）。
 *
 * 口径（与 P_plan / I_solutions 一致）：
 * - 单候选直接使用，不自动测速
 * - fixed 模式零自动探测；手动测速只展示结果，不改固定项
 * - 自动模式：180s 缓存直接命中；无缓存/过期时快速探测（每地址 1 个样本，
 *   网络收样窗口最多 1500ms）
 * - 手动测速：每地址最多 3 轮、各地址并行，共享 4500ms 网络截止；
 *   只有三轮齐全才算中位数，否则标失败
 * - 当前地址与最快者差值 ≤50ms 时保持；连续 3 次失败冷却 300s
 */

import {
  loadSelectionCache,
  patchSelection,
  readSelectionRaw,
  readMode,
  revisionOf,
  describe,
  CACHE_MS,
  TOLERANCE_MS,
  COOLDOWN_MS,
  FAILURE_LIMIT,
} from './config.js'
import { probeOnce } from './api.js'

const FAST_WINDOW_MS = 1500
const MANUAL_TOTAL_MS = 4500
const ROUND_WINDOW_MS = 1500
const MIN_PROBE_WINDOW_MS = 200
const MIN_STEP_MS = 30
const BUDGET_RESERVE_MS = 300

let reroute = null
let lastManual = null

function fallbackBase(bases, lastGood) {
  if (lastGood && bases.indexOf(lastGood) >= 0) return lastGood
  return bases.length ? bases[0] : ''
}

function median(values) {
  const sorted = values.slice().sort(function (a, b) { return a - b })
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle] : Math.round((sorted[middle - 1] + sorted[middle]) / 2)
}

function pickFastest(results) {
  let best = null
  results.forEach(function (item) {
    if (!item.ok) return
    if (!best || item.rtt < best.rtt) best = item
  })
  return best
}

/** 当前地址在容差内就保持，否则选最快 */
function pickWithTolerance(results, current) {
  const fastest = pickFastest(results)
  if (!fastest) return null
  if (current && current !== fastest.base) {
    const currentResult = results.filter(function (item) {
      return item.ok && item.base === current
    })[0]
    if (currentResult && fastest.rtt - currentResult.rtt <= TOLERANCE_MS) return currentResult
  }
  return fastest
}

async function runProbes(cfg, windowMs) {
  return Promise.all(cfg.bases.map(async function (base) {
    try {
      const rtt = await probeOnce(base, cfg.pass, windowMs)
      return { base: base, ok: true, rtt: rtt }
    } catch (error) {
      return { base: base, ok: false, error: describe(error) }
    }
  }))
}

function saveSuccess(cfg, chosen, sampleCount, manual) {
  patchSelection({
    configRevision: cfg.revision,
    checkedAt: Date.now(),
    lastGood: chosen.base,
    rtt: chosen.rtt,
    sampleCount: sampleCount,
    failures: 0,
    cooldownUntil: 0,
    manual: manual || null,
  })
}

function saveAllFailed(cfg) {
  const raw = readSelectionRaw() || {}
  const failures = (Number(raw.failures) || 0) + 1
  if (failures >= FAILURE_LIMIT) {
    patchSelection({
      configRevision: cfg.revision,
      checkedAt: 0,
      lastGood: '',
      lastGoodBeforeCooldown: raw.lastGood || '',
      failures: 0,
      cooldownUntil: Date.now() + COOLDOWN_MS,
      manual: null,
    })
  } else {
    patchSelection({
      configRevision: cfg.revision,
      checkedAt: 0,
      failures: failures,
      cooldownUntil: 0,
    })
  }
}

/**
 * 选出本次请求/进入使用的地址。
 *
 * @param cfg loadConfig() 的成功结果
 * @param options { budgetMs?:number, allowProbe?:boolean }
 */
export async function selectBase(cfg, options) {
  const opts = options || {}
  if (!cfg || !cfg.ok || !cfg.bases.length) {
    return { base: '', source: 'none', message: '尚未配置后端地址' }
  }
  if (cfg.bases.length === 1) {
    return { base: cfg.bases[0], source: 'single', rtt: null, sampleCount: 0 }
  }

  const mode = readMode()
  // 测速缓存过期不代表 lastGood 失效：容差比较与降级都优先用它
  const raw = readSelectionRaw() || {}
  const lastGood = raw.lastGood && cfg.bases.indexOf(raw.lastGood) >= 0 ? raw.lastGood : ''
  const cache = loadSelectionCache(cfg.bases, cfg.pass)
  if (mode.mode === 'fixed') {
    if (mode.fixedUrl && cfg.bases.indexOf(mode.fixedUrl) >= 0) {
      return { base: mode.fixedUrl, source: 'fixed', rtt: null, sampleCount: 0 }
    }
    return {
      base: fallbackBase(cfg.bases, lastGood),
      source: 'fixed-missing',
      message: '固定地址不在当前列表，请在详情页重新选择或改为自动',
    }
  }

  if (cache && lastGood && Date.now() - cache.checkedAt < CACHE_MS) {
    return {
      base: lastGood,
      source: 'cache',
      rtt: cache.rtt,
      sampleCount: cache.sampleCount,
    }
  }

  if (raw.cooldownUntil && raw.cooldownUntil > Date.now()) {
    return {
      base: fallbackBase(cfg.bases, lastGood),
      source: 'cooldown',
      message: '近期连续探测失败，暂时使用最近可用地址',
    }
  }

  if (opts.allowProbe === false) {
    return { base: fallbackBase(cfg.bases, lastGood), source: 'stale' }
  }

  let windowMs = FAST_WINDOW_MS
  if (opts.budgetMs > 0) {
    windowMs = Math.min(FAST_WINDOW_MS, opts.budgetMs - BUDGET_RESERVE_MS)
  }
  if (windowMs < MIN_PROBE_WINDOW_MS) {
    return { base: fallbackBase(cfg.bases, lastGood), source: 'no-budget' }
  }

  const results = await runProbes(cfg, windowMs)
  const chosen = pickWithTolerance(results, lastGood)
  if (chosen) {
    saveSuccess(cfg, chosen, 1, null)
    return {
      base: chosen.base,
      source: 'probe',
      rtt: chosen.rtt,
      sampleCount: 1,
      results: results,
    }
  }
  saveAllFailed(cfg)
  return {
    base: fallbackBase(cfg.bases, lastGood),
    source: 'degraded',
    message: '所有候选地址都探测失败，已回退到最近可用地址',
    results: results,
  }
}

/**
 * 手动完整测速：所有候选并行，每个候选顺序最多三轮，共享 4500ms 截止。
 * 只有三轮齐全才形成中位数；超窗的不计成功且不再发下一步。
 */
export async function manualTest(cfg) {
  if (!cfg || !cfg.ok || !cfg.bases.length) {
    return { results: [], elapsed: 0 }
  }
  const started = Date.now()
  const deadline = started + MANUAL_TOTAL_MS
  const results = await Promise.all(cfg.bases.map(async function (base) {
    const samples = []
    for (let round = 0; round < 3; round += 1) {
      const remain = deadline - Date.now()
      if (remain < MIN_STEP_MS) break
      try {
        samples.push(await probeOnce(base, cfg.pass, Math.min(ROUND_WINDOW_MS, remain)))
      } catch (error) {
        break
      }
    }
    const ok = samples.length === 3
    return {
      base: base,
      samples: samples,
      sampleCount: samples.length,
      ok: ok,
      rtt: ok ? median(samples) : null,
      error: ok ? '' : (samples.length ? '样本不足（' + samples.length + '/3）' : '探测失败'),
    }
  }))
  const elapsed = Date.now() - started
  lastManual = { revision: cfg.revision, results: results, elapsed: elapsed }

  // fixed 模式只展示结果，不改固定项；自动模式用测速结果更新缓存
  if (readMode().mode !== 'fixed') {
    const raw = readSelectionRaw() || {}
    const current = raw.lastGood && cfg.bases.indexOf(raw.lastGood) >= 0 ? raw.lastGood : ''
    const chosen = pickWithTolerance(results, current)
    if (chosen) {
      saveSuccess(cfg, chosen, 3, results)
    } else {
      saveAllFailed(cfg)
    }
  }
  return { results: results, elapsed: elapsed }
}

/** 登录校验时已经拿到一组快速探测结果，直接记为本次有效缓存 */
export function rememberProbe(cfg, results) {
  if (!cfg || !cfg.bases || !cfg.bases.length) return null
  const raw = readSelectionRaw() || {}
  const current = raw.lastGood && cfg.bases.indexOf(raw.lastGood) >= 0 ? raw.lastGood : ''
  const chosen = pickWithTolerance(results, current)
  if (chosen) saveSuccess(cfg, chosen, 1, null)
  return chosen
}

/** 与当前配置代数匹配的手动测速结果；详情页刷新时展示 */
export function getLastManual(cfg) {
  if (!lastManual || !cfg || !cfg.ok) return null
  if (lastManual.revision !== cfg.revision) return null
  return lastManual
}

/**
 * 插件自身业务请求失败后触发一次合并重测。
 *
 * 不重放失败请求、不强制导航正在显示的页面；后续请求与下次进入使用新选择。
 * 同一配置代数内并发失败只跑一次探测。
 */
export function noteBusinessFailure(cfg) {
  if (!cfg || !cfg.ok || cfg.bases.length < 2) return Promise.resolve(null)
  if (reroute && reroute.revision === cfg.revision) return reroute.promise
  // 让下次 selectBase 不再命中缓存
  patchSelection({ checkedAt: 0 })
  const promise = runProbes(cfg, FAST_WINDOW_MS).then(function (results) {
    const raw = readSelectionRaw() || {}
    const current = raw.lastGood && cfg.bases.indexOf(raw.lastGood) >= 0 ? raw.lastGood : ''
    const chosen = pickWithTolerance(results, current)
    if (chosen) {
      saveSuccess(cfg, chosen, 1, null)
    } else {
      saveAllFailed(cfg)
    }
    return results
  }).catch(function (error) {
    ctx.log.w('qcbooklog: 失败后重测异常 ' + describe(error))
    return null
  })
  reroute = { revision: cfg.revision, promise: promise }
  promise.then(function () {
    if (reroute && reroute.promise === promise) reroute = null
  })
  return promise
}

/** 成功的插件动作后使本实例的测速选择失效（下次进入/恢复重新选） */
export function invalidateSelection(cfg) {
  if (!cfg || !cfg.ok) return
  patchSelection({ configRevision: cfg.revision, checkedAt: 0, manual: null })
}
