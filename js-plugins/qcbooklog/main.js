// qcbooklog/src/config.js
var SLOT_BASES = "baseUrls";
var SLOT_LEGACY = "baseUrl";
var SLOT_PASS = "passcode";
var SELECTION_FILE = "selection.json";
var DEFAULT_BASE = "http://127.0.0.1:3000";
var MAX_BASES = 5;
var CACHE_MS = 18e4;
var TOLERANCE_MS = 50;
var COOLDOWN_MS = 3e5;
var FAILURE_LIMIT = 3;
var MAX_BASE_LENGTH = 512;
function isPrivateHost(host) {
  if (!host) return false;
  if (host === "localhost" || host === "::1") return true;
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  const octets = parts.map(function(part) {
    if (!/^\d{1,3}$/.test(part)) return -1;
    return Number(part);
  });
  if (octets.some(function(value) {
    return value < 0 || value > 255;
  })) return false;
  const a = octets[0];
  const b = octets[1];
  if (a === 127) return true;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}
function validateBase(raw) {
  let value = String(raw === void 0 || raw === null ? "" : raw).trim();
  if (!value) return { ok: false, error: "\u5730\u5740\u4E3A\u7A7A" };
  if (!/^https?:\/\//i.test(value)) value = "http://" + value;
  if (value.length > MAX_BASE_LENGTH) return { ok: false, error: "\u5730\u5740\u8FC7\u957F\uFF08\u6700\u591A " + MAX_BASE_LENGTH + " \u5B57\u7B26\uFF09" };
  if (/^https?:\/\/[^/?#]*@/i.test(value)) {
    return { ok: false, error: "\u5730\u5740\u4E0D\u80FD\u5305\u542B\u7528\u6237\u540D\u6216\u5BC6\u7801" };
  }
  const matched = /^(https?):\/\/([^/?#]+)(\/[^?#]*)?$/i.exec(value);
  if (!matched) return { ok: false, error: "\u53EA\u652F\u6301 http/https \u7684\u5B8C\u6574\u5730\u5740" };
  const scheme = matched[1].toLowerCase();
  const authority = matched[2];
  const path = (matched[3] || "").replace(/\/+$/, "");
  let host = "";
  let port = "";
  if (authority.charAt(0) === "[") {
    const end = authority.indexOf("]");
    if (end < 0) return { ok: false, error: "IPv6 \u5730\u5740\u7F3A\u5C11\u53F3\u65B9\u62EC\u53F7" };
    host = authority.slice(1, end);
    const rest = authority.slice(end + 1);
    if (rest && rest.charAt(0) !== ":") return { ok: false, error: "\u5730\u5740\u7AEF\u53E3\u683C\u5F0F\u4E0D\u6B63\u786E" };
    port = rest ? rest.slice(1) : "";
  } else {
    const colon = authority.lastIndexOf(":");
    if (colon >= 0) {
      host = authority.slice(0, colon);
      port = authority.slice(colon + 1);
    } else {
      host = authority;
    }
  }
  if (!host) return { ok: false, error: "\u7F3A\u5C11\u4E3B\u673A\u540D" };
  host = host.toLowerCase();
  if (port && !/^\d{1,5}$/.test(port)) return { ok: false, error: "\u7AEF\u53E3\u5FC5\u987B\u662F\u6570\u5B57" };
  if (port) {
    const number = Number(port);
    if (number <= 0 || number > 65535) return { ok: false, error: "\u7AEF\u53E3\u8D85\u51FA\u8303\u56F4" };
    if (scheme === "http" && number === 80 || scheme === "https" && number === 443) port = "";
  }
  if (!isPrivateHost(host)) {
    return {
      ok: false,
      error: "\u4E3B\u673A\u4EC5\u5141\u8BB8 localhost\u3001\u56DE\u73AF\u6216\u5185\u7F51 IPv4\uFF0810/8\u3001172.16/12\u3001192.168/16\uFF09\u4E0E ::1"
    };
  }
  const hostText = host.indexOf(":") >= 0 ? "[" + host + "]" : host;
  return { ok: true, value: scheme + "://" + hostText + (port ? ":" + port : "") + path };
}
function parseBaseInput(text) {
  const raw = String(text === void 0 || text === null ? "" : text);
  const items = raw.split(";");
  const urls = [];
  const errors = [];
  items.forEach(function(item) {
    const trimmed = item.trim();
    if (!trimmed) return;
    const result = validateBase(trimmed);
    if (!result.ok) {
      errors.push(trimmed + "\uFF1A" + result.error);
      return;
    }
    if (urls.indexOf(result.value) < 0) urls.push(result.value);
  });
  if (raw.trim() && urls.length === 0 && errors.length === 0) {
    errors.push("\u6CA1\u6709\u53EF\u7528\u7684\u5730\u5740");
  }
  if (urls.length > MAX_BASES) {
    errors.push("\u6700\u591A\u53EA\u80FD\u4FDD\u5B58 " + MAX_BASES + " \u4E2A\u5730\u5740\uFF08\u5F53\u524D " + urls.length + " \u4E2A\uFF09");
  }
  return { urls, errors };
}
function hashString(text) {
  let hash = 2166136261;
  const value = String(text || "");
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = hash * 16777619 >>> 0;
  }
  return ("00000000" + hash.toString(16)).slice(-8);
}
function revisionOf(bases, pass) {
  return hashString((bases || []).join(";") + "#" + hashString(pass || "") + "#" + (bases || []).length);
}
function readSelectionRaw() {
  try {
    const text = ctx.files.read(SELECTION_FILE);
    if (!text) return null;
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed;
  } catch (error) {
    return null;
  }
}
function writeSelectionRaw(value) {
  try {
    ctx.files.write(SELECTION_FILE, JSON.stringify(value || {}));
  } catch (error) {
    ctx.log.w("qcbooklog: \u5199\u5165 " + SELECTION_FILE + " \u5931\u8D25 " + describe(error));
  }
}
function readMode() {
  const raw = readSelectionRaw() || {};
  return {
    mode: raw.mode === "fixed" ? "fixed" : "auto",
    fixedUrl: typeof raw.fixedUrl === "string" ? raw.fixedUrl : ""
  };
}
function patchSelection(patch) {
  const raw = readSelectionRaw() || {};
  const next = {};
  Object.keys(raw).forEach(function(key) {
    next[key] = raw[key];
  });
  Object.keys(patch || {}).forEach(function(key) {
    next[key] = patch[key];
  });
  next.schemaVersion = 1;
  writeSelectionRaw(next);
  return next;
}
function loadSelectionCache(bases, pass) {
  const raw = readSelectionRaw();
  if (!raw) return null;
  if (raw.schemaVersion !== 1) return null;
  if (raw.configRevision !== revisionOf(bases, pass)) return null;
  if (typeof raw.checkedAt !== "number" || raw.checkedAt <= 0) return null;
  return raw;
}
function clearSelection() {
  try {
    ctx.files.write(SELECTION_FILE, "");
  } catch (error) {
    ctx.log.w("qcbooklog: \u6E05\u7A7A " + SELECTION_FILE + " \u5931\u8D25 " + describe(error));
  }
}
function decodeStoredBases(text) {
  const parsed = JSON.parse(text);
  if (!Array.isArray(parsed)) throw new Error("\u4E0D\u662F\u6570\u7EC4");
  const urls = [];
  parsed.forEach(function(item) {
    const result = validateBase(item);
    if (!result.ok) throw new Error(String(item) + "\uFF1A" + result.error);
    if (urls.indexOf(result.value) < 0) urls.push(result.value);
  });
  if (urls.length < 1 || urls.length > MAX_BASES) throw new Error("\u5730\u5740\u6570\u91CF\u4E0D\u5408\u6CD5");
  return urls;
}
function loadConfig() {
  const pass = String(ctx.credentials.get(SLOT_PASS) || "").trim();
  const stored = ctx.credentials.get(SLOT_BASES);
  const legacyRaw = ctx.credentials.get(SLOT_LEGACY);
  const legacy = legacyRaw ? validateBase(legacyRaw) : { ok: false };
  const legacyValue = legacy.ok ? legacy.value : "";
  if (stored) {
    if (!pass) {
      return { ok: false, reason: "\u5C1A\u672A\u586B\u5199\u8BBF\u95EE\u53E3\u4EE4", pass, bases: [] };
    }
    try {
      const bases = decodeStoredBases(stored);
      return {
        ok: true,
        bases,
        pass,
        revision: revisionOf(bases, pass)
      };
    } catch (error) {
      return {
        ok: false,
        reason: "\u5730\u5740\u914D\u7F6E\u5DF2\u635F\u574F\uFF0C\u8BF7\u91CD\u65B0\u586B\u5199\u540E\u7AEF\u5730\u5740\uFF08" + describe(error) + "\uFF09",
        pass,
        bases: legacyValue ? [legacyValue] : []
      };
    }
  }
  if (legacyValue && pass) {
    const bases = [legacyValue];
    try {
      ctx.credentials.set(SLOT_BASES, JSON.stringify(bases));
    } catch (error) {
      ctx.log.w("qcbooklog: \u8FC1\u79FB\u65E7\u5730\u5740\u5931\u8D25 " + describe(error));
    }
    return {
      ok: true,
      bases,
      pass,
      revision: revisionOf(bases, pass)
    };
  }
  return {
    ok: false,
    reason: "\u5C1A\u672A\u586B\u5199\u540E\u7AEF\u5730\u5740\u4E0E\u8BBF\u95EE\u53E3\u4EE4",
    pass,
    bases: []
  };
}
function saveConfig(bases, pass, mode, fixedUrl) {
  const list = (bases || []).slice(0, MAX_BASES);
  if (!list.length) throw new Error("\u81F3\u5C11\u9700\u8981\u4E00\u4E2A\u5730\u5740");
  ctx.credentials.set(SLOT_BASES, JSON.stringify(list));
  ctx.credentials.set(SLOT_PASS, pass);
  ctx.credentials.set(SLOT_LEGACY, mode === "fixed" && fixedUrl ? fixedUrl : list[0]);
  const raw = readSelectionRaw() || {};
  patchSelection({
    mode: mode === "fixed" ? "fixed" : "auto",
    fixedUrl: mode === "fixed" ? String(fixedUrl || "") : "",
    configRevision: revisionOf(list, pass),
    checkedAt: 0,
    lastGood: "",
    rtt: null,
    sampleCount: 0,
    failures: 0,
    cooldownUntil: 0,
    manual: null,
    // 保底字段，避免旧文件缺少类型时被当成损坏
    schemaVersion: 1,
    modeSavedAt: Date.now(),
    previousRevision: raw.configRevision || ""
  });
}
function describe(error) {
  const message = error && error.message ? error.message : String(error);
  return message.length > 120 ? message.slice(0, 120) + "\u2026" : message;
}

// qcbooklog/src/api.js
var HTTP_TIMEOUT_MS = 4e3;
var probeAuthed = {};
var authedKey = "";
function sessionName(prefix, base, pass) {
  return prefix + "-" + revisionOf([base], pass).slice(0, 8);
}
function businessSession(base, pass) {
  return sessionName("qc", base, pass);
}
function resetAuth() {
  authedKey = "";
  Object.keys(probeAuthed).forEach(function(key) {
    delete probeAuthed[key];
  });
}
async function ensureAuth(base, pass, timeoutMs) {
  const key = base + "|" + pass;
  if (authedKey === key) return;
  const res = await ctx.http.request(
    "GET",
    base + "/api/version?t=" + encodeURIComponent(pass),
    null,
    {
      followRedirects: false,
      timeoutMs: Number(timeoutMs) > 0 ? Number(timeoutMs) : HTTP_TIMEOUT_MS,
      retry: false,
      headers: { Accept: "application/json" }
    },
    businessSession(base, pass)
  );
  if (!(res.ok || res.status === 302)) {
    authedKey = "";
    throw new Error("\u53E3\u4EE4\u6821\u9A8C\u5931\u8D25\uFF08HTTP " + res.status + "\uFF09");
  }
  authedKey = key;
}
async function requestApi(base, pass, path, options) {
  const opts = options || {};
  const method = opts.method || "GET";
  const headers = { Accept: "application/json" };
  const body = opts.body === void 0 ? null : JSON.stringify(opts.body);
  if (body !== null) headers["Content-Type"] = "application/json";
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : HTTP_TIMEOUT_MS;
  const session = businessSession(base, pass);
  await ensureAuth(base, pass, timeoutMs);
  let res = await ctx.http.request(method, base + path, body, {
    headers,
    timeoutMs
  }, session);
  if (res.status === 401) {
    authedKey = "";
    await ensureAuth(base, pass, timeoutMs);
    res = await ctx.http.request(method, base + path, body, {
      headers,
      timeoutMs
    }, session);
  }
  if (!res.ok) {
    const text = String(res.body || "").slice(0, 140);
    throw new Error("HTTP " + res.status + (text ? "\uFF1A" + text : ""));
  }
  if (!res.body) return null;
  try {
    return JSON.parse(res.body);
  } catch (error) {
    throw new Error("\u8FD4\u56DE\u5185\u5BB9\u4E0D\u662F JSON");
  }
}
async function probeOnce(base, pass, timeoutMs) {
  const started = Date.now();
  const session = sessionName("qc-probe", base, pass);
  const balance = function() {
    return timeoutMs - (Date.now() - started);
  };
  if (!probeAuthed[session]) {
    if (balance() <= 0) throw new Error("\u63A2\u6D4B\u8D85\u65F6");
    const auth = await ctx.http.request(
      "GET",
      base + "/api/version?t=" + encodeURIComponent(pass),
      null,
      {
        followRedirects: false,
        timeoutMs: balance(),
        retry: false,
        headers: { Accept: "application/json" }
      },
      session
    );
    if (auth.status !== 302 && !auth.ok) {
      throw new Error("HTTP " + auth.status);
    }
    probeAuthed[session] = true;
  }
  const left = balance();
  if (left <= 0) throw new Error("\u63A2\u6D4B\u8D85\u65F6");
  const res = await ctx.http.request(
    "GET",
    base + "/api/books/count",
    null,
    {
      timeoutMs: left,
      retry: false,
      headers: { Accept: "application/json" }
    },
    session
  );
  if (!res.ok) {
    delete probeAuthed[session];
    throw new Error("HTTP " + res.status);
  }
  let payload = null;
  try {
    payload = JSON.parse(String(res.body || ""));
  } catch (error) {
    delete probeAuthed[session];
    throw new Error("\u5065\u5EB7\u54CD\u5E94\u4E0D\u662F JSON");
  }
  if (!payload || typeof payload.count !== "number") {
    delete probeAuthed[session];
    throw new Error("\u5065\u5EB7\u54CD\u5E94\u7F3A\u5C11 count");
  }
  return Date.now() - started;
}

// qcbooklog/src/selection.js
var FAST_WINDOW_MS = 1500;
var MANUAL_TOTAL_MS = 4500;
var ROUND_WINDOW_MS = 1500;
var MIN_PROBE_WINDOW_MS = 200;
var MIN_STEP_MS = 30;
var BUDGET_RESERVE_MS = 300;
var reroute = null;
var lastManual = null;
function fallbackBase(bases, lastGood) {
  if (lastGood && bases.indexOf(lastGood) >= 0) return lastGood;
  return bases.length ? bases[0] : "";
}
function median(values) {
  const sorted = values.slice().sort(function(a, b) {
    return a - b;
  });
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : Math.round((sorted[middle - 1] + sorted[middle]) / 2);
}
function pickFastest(results) {
  let best = null;
  results.forEach(function(item) {
    if (!item.ok) return;
    if (!best || item.rtt < best.rtt) best = item;
  });
  return best;
}
function pickWithTolerance(results, current) {
  const fastest = pickFastest(results);
  if (!fastest) return null;
  if (current && current !== fastest.base) {
    const currentResult = results.filter(function(item) {
      return item.ok && item.base === current;
    })[0];
    if (currentResult && fastest.rtt - currentResult.rtt <= TOLERANCE_MS) return currentResult;
  }
  return fastest;
}
async function runProbes(cfg, windowMs) {
  return Promise.all(cfg.bases.map(async function(base) {
    try {
      const rtt = await probeOnce(base, cfg.pass, windowMs);
      return { base, ok: true, rtt };
    } catch (error) {
      return { base, ok: false, error: describe(error) };
    }
  }));
}
function saveSuccess(cfg, chosen, sampleCount, manual) {
  patchSelection({
    configRevision: cfg.revision,
    checkedAt: Date.now(),
    lastGood: chosen.base,
    rtt: chosen.rtt,
    sampleCount,
    failures: 0,
    cooldownUntil: 0,
    manual: manual || null
  });
}
function saveAllFailed(cfg) {
  const raw = readSelectionRaw() || {};
  const failures = (Number(raw.failures) || 0) + 1;
  if (failures >= FAILURE_LIMIT) {
    patchSelection({
      configRevision: cfg.revision,
      checkedAt: 0,
      lastGood: "",
      lastGoodBeforeCooldown: raw.lastGood || "",
      failures: 0,
      cooldownUntil: Date.now() + COOLDOWN_MS,
      manual: null
    });
  } else {
    patchSelection({
      configRevision: cfg.revision,
      checkedAt: 0,
      failures,
      cooldownUntil: 0
    });
  }
}
async function selectBase(cfg, options) {
  const opts = options || {};
  if (!cfg || !cfg.ok || !cfg.bases.length) {
    return { base: "", source: "none", message: "\u5C1A\u672A\u914D\u7F6E\u540E\u7AEF\u5730\u5740" };
  }
  if (cfg.bases.length === 1) {
    return { base: cfg.bases[0], source: "single", rtt: null, sampleCount: 0 };
  }
  const mode = readMode();
  const raw = readSelectionRaw() || {};
  const lastGood = raw.lastGood && cfg.bases.indexOf(raw.lastGood) >= 0 ? raw.lastGood : "";
  const cache = loadSelectionCache(cfg.bases, cfg.pass);
  if (mode.mode === "fixed") {
    if (mode.fixedUrl && cfg.bases.indexOf(mode.fixedUrl) >= 0) {
      return { base: mode.fixedUrl, source: "fixed", rtt: null, sampleCount: 0 };
    }
    return {
      base: fallbackBase(cfg.bases, lastGood),
      source: "fixed-missing",
      message: "\u56FA\u5B9A\u5730\u5740\u4E0D\u5728\u5F53\u524D\u5217\u8868\uFF0C\u8BF7\u5728\u8BE6\u60C5\u9875\u91CD\u65B0\u9009\u62E9\u6216\u6539\u4E3A\u81EA\u52A8"
    };
  }
  if (cache && lastGood && Date.now() - cache.checkedAt < CACHE_MS) {
    return {
      base: lastGood,
      source: "cache",
      rtt: cache.rtt,
      sampleCount: cache.sampleCount
    };
  }
  if (raw.cooldownUntil && raw.cooldownUntil > Date.now()) {
    return {
      base: fallbackBase(cfg.bases, lastGood),
      source: "cooldown",
      message: "\u8FD1\u671F\u8FDE\u7EED\u63A2\u6D4B\u5931\u8D25\uFF0C\u6682\u65F6\u4F7F\u7528\u6700\u8FD1\u53EF\u7528\u5730\u5740"
    };
  }
  if (opts.allowProbe === false) {
    return { base: fallbackBase(cfg.bases, lastGood), source: "stale" };
  }
  let windowMs = FAST_WINDOW_MS;
  if (opts.budgetMs > 0) {
    windowMs = Math.min(FAST_WINDOW_MS, opts.budgetMs - BUDGET_RESERVE_MS);
  }
  if (windowMs < MIN_PROBE_WINDOW_MS) {
    return { base: fallbackBase(cfg.bases, lastGood), source: "no-budget" };
  }
  const results = await runProbes(cfg, windowMs);
  const chosen = pickWithTolerance(results, lastGood);
  if (chosen) {
    saveSuccess(cfg, chosen, 1, null);
    return {
      base: chosen.base,
      source: "probe",
      rtt: chosen.rtt,
      sampleCount: 1,
      results
    };
  }
  saveAllFailed(cfg);
  return {
    base: fallbackBase(cfg.bases, lastGood),
    source: "degraded",
    message: "\u6240\u6709\u5019\u9009\u5730\u5740\u90FD\u63A2\u6D4B\u5931\u8D25\uFF0C\u5DF2\u56DE\u9000\u5230\u6700\u8FD1\u53EF\u7528\u5730\u5740",
    results
  };
}
async function manualTest(cfg) {
  if (!cfg || !cfg.ok || !cfg.bases.length) {
    return { results: [], elapsed: 0 };
  }
  const started = Date.now();
  const deadline = started + MANUAL_TOTAL_MS;
  const results = await Promise.all(cfg.bases.map(async function(base) {
    const samples = [];
    for (let round = 0; round < 3; round += 1) {
      const remain = deadline - Date.now();
      if (remain < MIN_STEP_MS) break;
      try {
        samples.push(await probeOnce(base, cfg.pass, Math.min(ROUND_WINDOW_MS, remain)));
      } catch (error) {
        break;
      }
    }
    const ok = samples.length === 3;
    return {
      base,
      samples,
      sampleCount: samples.length,
      ok,
      rtt: ok ? median(samples) : null,
      error: ok ? "" : samples.length ? "\u6837\u672C\u4E0D\u8DB3\uFF08" + samples.length + "/3\uFF09" : "\u63A2\u6D4B\u5931\u8D25"
    };
  }));
  const elapsed = Date.now() - started;
  lastManual = { revision: cfg.revision, results, elapsed };
  if (readMode().mode !== "fixed") {
    const raw = readSelectionRaw() || {};
    const current = raw.lastGood && cfg.bases.indexOf(raw.lastGood) >= 0 ? raw.lastGood : "";
    const chosen = pickWithTolerance(results, current);
    if (chosen) {
      saveSuccess(cfg, chosen, 3, results);
    } else {
      saveAllFailed(cfg);
    }
  }
  return { results, elapsed };
}
function rememberProbe(cfg, results) {
  if (!cfg || !cfg.bases || !cfg.bases.length) return null;
  const raw = readSelectionRaw() || {};
  const current = raw.lastGood && cfg.bases.indexOf(raw.lastGood) >= 0 ? raw.lastGood : "";
  const chosen = pickWithTolerance(results, current);
  if (chosen) saveSuccess(cfg, chosen, 1, null);
  return chosen;
}
function getLastManual(cfg) {
  if (!lastManual || !cfg || !cfg.ok) return null;
  if (lastManual.revision !== cfg.revision) return null;
  return lastManual;
}
function noteBusinessFailure(cfg) {
  if (!cfg || !cfg.ok || cfg.bases.length < 2) return Promise.resolve(null);
  if (reroute && reroute.revision === cfg.revision) return reroute.promise;
  patchSelection({ checkedAt: 0 });
  const promise = runProbes(cfg, FAST_WINDOW_MS).then(function(results) {
    const raw = readSelectionRaw() || {};
    const current = raw.lastGood && cfg.bases.indexOf(raw.lastGood) >= 0 ? raw.lastGood : "";
    const chosen = pickWithTolerance(results, current);
    if (chosen) {
      saveSuccess(cfg, chosen, 1, null);
    } else {
      saveAllFailed(cfg);
    }
    return results;
  }).catch(function(error) {
    ctx.log.w("qcbooklog: \u5931\u8D25\u540E\u91CD\u6D4B\u5F02\u5E38 " + describe(error));
    return null;
  });
  reroute = { revision: cfg.revision, promise };
  promise.then(function() {
    if (reroute && reroute.promise === promise) reroute = null;
  });
  return promise;
}
function invalidateSelection(cfg) {
  if (!cfg || !cfg.ok) return;
  patchSelection({ configRevision: cfg.revision, checkedAt: 0, manual: null });
}

// qcbooklog/src/status.js
function modeText() {
  return readMode().mode === "fixed" ? "\u56FA\u5B9A\u5730\u5740" : "\u81EA\u52A8\u9009\u62E9";
}
function candidateText(cfg, selection) {
  const manual = getLastManual(cfg);
  const fixedUrl = readMode().fixedUrl;
  return cfg.bases.map(function(base, index) {
    const marks = [];
    if (base === fixedUrl) marks.push("\u56FA\u5B9A");
    if (selection && base === selection.base) marks.push("\u5F53\u524D");
    let status = "\u5F85\u6D4B";
    if (manual) {
      const result = manual.results.filter(function(item) {
        return item.base === base;
      })[0];
      if (result) {
        status = result.ok ? result.rtt + " ms \xB7 " + result.sampleCount + " \u4E2A\u6837\u672C" : "\u5931\u8D25\uFF1A" + result.error;
      }
    } else if (selection && base === selection.base && selection.rtt) {
      status = selection.rtt + " ms";
    } else if (selection && base === selection.base) {
      status = "\u5F53\u524D\u4F7F\u7528";
    }
    return index + 1 + ". " + base + (marks.length ? "\uFF08" + marks.join("\xB7") + "\uFF09" : "") + " \xB7 " + status;
  }).join("\n");
}
function addressBlocks(cfg, selection) {
  const cache = loadSelectionCache(cfg.bases, cfg.pass);
  const manual = getLastManual(cfg);
  const entries = [
    { key: "\u6A21\u5F0F", value: modeText() },
    { key: "\u5F53\u524D\u5730\u5740", value: selection && selection.base ? selection.base : "\u2014" }
  ];
  if (selection && selection.rtt) {
    entries.push({ key: "\u6700\u8FD1\u6D4B\u901F", value: selection.rtt + " ms" });
  }
  if (cache && cache.checkedAt) {
    entries.push({ key: "\u6D4B\u901F\u7F13\u5B58", value: "\u6709\u6548" });
  }
  if (manual) {
    entries.push({ key: "\u624B\u52A8\u6D4B\u901F", value: manual.elapsed + " ms\uFF08\u7F51\u7EDC\u7A97\u53E3\uFF09" });
  }
  const blocks = [
    {
      type: "column",
      title: "\u5730\u5740\u4E0E\u6D4B\u901F",
      children: [{ type: "keyValue", entries }]
    },
    { type: "text", body: candidateText(cfg, selection), tone: "MUTED" },
    {
      type: "row",
      children: [
        { type: "button", label: "\u6D4B\u901F", actionId: "speed-test", primary: true },
        { type: "button", label: "\u56FA\u5B9A\u5F53\u524D", actionId: "fix-current" },
        { type: "button", label: "\u6539\u4E3A\u81EA\u52A8", actionId: "mode-auto" }
      ]
    }
  ];
  if (selection && selection.message) {
    blocks.push({ type: "text", body: selection.message, tone: "MUTED" });
  }
  return blocks;
}

// qcbooklog/src/actions.js
var ACTION_REFRESH = "refresh";
var ACTION_SCAN_ADD = "scan-add";
var ACTION_DELETE_BOOK = "delete-book";
var ACTION_SPEED_TEST = "speed-test";
var ACTION_FIX_CURRENT = "fix-current";
var ACTION_MODE_AUTO = "mode-auto";

// qcbooklog/src/detail-blocks.js
function dateStr(offsetDays) {
  const d = /* @__PURE__ */ new Date();
  d.setDate(d.getDate() + offsetDays);
  const mm = ("0" + (d.getMonth() + 1)).slice(-2);
  const dd = ("0" + d.getDate()).slice(-2);
  return d.getFullYear() + "-" + mm + "-" + dd;
}
function formatMinutes(total) {
  const minutes = Math.round(Number(total) || 0);
  if (minutes <= 0) return "0 \u5206\u949F";
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h > 0 ? h + " \u5C0F\u65F6 " + m + " \u5206" : m + " \u5206\u949F";
}
function shortDate(value) {
  const text = String(value || "");
  return text.length >= 10 ? text.slice(5, 10) : text;
}
function authorOf(book) {
  if (!book) return "";
  const raw = book.author || book.authors;
  if (Array.isArray(raw)) return raw.join(" / ");
  return String(raw || "");
}
function buildDetailBlocks(countRes, summaryRes, addedRes, recentRes, dailyRes, cfg, selection) {
  const totalBooks = Number(countRes && countRes.count) || 0;
  const summary = summaryRes && summaryRes.data || {};
  const added = addedRes && addedRes.list || [];
  const recent = pickRecentlyRead(recentRes && recentRes.list || []);
  const daily = dailyRes && dailyRes.data || [];
  const blocks = [
    {
      type: "row",
      children: [
        { type: "button", label: "\u626B\u7801\u6DFB\u52A0", actionId: ACTION_SCAN_ADD, primary: true },
        { type: "button", label: "\u5237\u65B0", actionId: ACTION_REFRESH },
        // 沉浸页直接铺 QCBookLog 自己的 Web 界面；地址由运行时选出。
        { type: "button", label: "\u6253\u5F00\u4E66\u67B6", launch: "surface" }
      ]
    }
  ].concat(addressBlocks(cfg, selection));
  blocks.push({
    type: "column",
    title: "\u9605\u8BFB\u603B\u89C8",
    card: true,
    widget: { id: "overview", title: "\u9605\u8BFB\u603B\u89C8", size: "large" },
    children: [
      {
        type: "keyValue",
        entries: [
          { key: "\u5728\u5E93\u4E66\u7C4D", value: totalBooks + " \u672C" },
          { key: "\u7D2F\u8BA1\u9605\u8BFB", value: formatMinutes(summary.totalTime), tone: "OK" },
          { key: "\u8BFB\u8FC7\u7684\u4E66", value: (Number(summary.totalBooks) || 0) + " \u672C" },
          { key: "\u6700\u8FD1\u9605\u8BFB", value: summary.latestReadDate ? String(summary.latestReadDate).slice(0, 10) : "\u6682\u65E0\u8BB0\u5F55" }
        ]
      }
    ]
  });
  blocks.push({
    type: "chart",
    title: "\u8FD1 7 \u5929\u9605\u8BFB\u65F6\u957F",
    card: true,
    widget: { id: "reading-trend", title: "\u9605\u8BFB\u8D8B\u52BF", size: "large" },
    chart: {
      kind: "bar",
      bars: fillDaily(daily).map(function(item) {
        return { label: shortDate(item.stat_date), value: Math.round(Number(item.total_time) || 0) };
      }),
      unit: " \u5206\u949F",
      highlightIndex: 6
    }
  });
  blocks.push({
    type: "column",
    title: "\u8FD1\u671F\u6DFB\u52A0",
    card: true,
    widget: { id: "recent-added", title: "\u8FD1\u671F\u6DFB\u52A0", size: "large" },
    children: [
      listBlock(added, "\u8FD8\u6CA1\u6709\u65B0\u4E66", function(book) {
        const date = String(book.timestamp || book.createTime || "").slice(0, 10);
        return {
          body: "\u300A" + (book.title || "\u672A\u547D\u540D") + "\u300B\n" + (authorOf(book) || "\u672A\u77E5\u4F5C\u8005") + " \xB7 " + date,
          id: book.id
        };
      })
    ]
  });
  blocks.push({
    type: "column",
    title: "\u8FD1\u671F\u9605\u8BFB",
    card: true,
    widget: { id: "recent-reading", title: "\u8FD1\u671F\u9605\u8BFB", size: "large" },
    children: [
      listBlock(recent, "\u6700\u8FD1\u8FD8\u6CA1\u6709\u9605\u8BFB\u8BB0\u5F55", function(book) {
        const date = String(book.last_read_date || "").slice(0, 10);
        const progress = book.read_pages !== void 0 && book.read_pages !== null ? "\u5DF2\u8BFB " + book.read_pages + " \u9875" : formatMinutes(book.total_reading_time || 0);
        return {
          body: "\u300A" + (book.title || "\u672A\u547D\u540D") + "\u300B\n" + (authorOf(book) || "\u672A\u77E5\u4F5C\u8005") + " \xB7 " + progress + (date ? " \xB7 " + date : ""),
          id: book.id
        };
      })
    ]
  });
  return blocks;
}
function fillDaily(daily) {
  const byDate = {};
  daily.forEach(function(item) {
    if (item && item.stat_date) byDate[String(item.stat_date).slice(0, 10)] = item;
  });
  const out = [];
  for (let i = -6; i <= 0; i += 1) {
    const key = dateStr(i);
    out.push(byDate[key] || { stat_date: key, total_time: 0 });
  }
  return out;
}
function pickRecentlyRead(books) {
  return books.filter(function(book) {
    return book && book.last_read_date;
  }).sort(function(a, b) {
    return String(b.last_read_date).localeCompare(String(a.last_read_date));
  }).slice(0, 6);
}
function listBlock(books, emptyHint, toRow) {
  if (!books || books.length === 0) {
    return { type: "text", body: emptyHint, tone: "MUTED" };
  }
  return {
    type: "list",
    separator: true,
    dense: true,
    items: books.map(function(book) {
      const row = toRow(book);
      return [
        { type: "text", body: row.body },
        {
          type: "button",
          label: "\u5220\u9664",
          actionId: ACTION_DELETE_BOOK,
          payload: String(row.id === void 0 ? "" : row.id)
        }
      ];
    })
  };
}

// qcbooklog/src/ui.js
var READER_ID = 0;
async function detailUi() {
  const cfg = loadConfig();
  if (!cfg.ok) {
    return [
      {
        type: "text",
        title: "\u5148\u914D\u7F6E\u540E\u7AEF\u5730\u5740\u4E0E\u53E3\u4EE4",
        body: cfg.reason + "\u3002\n\u56DE\u5230\u63D2\u4EF6\u5217\u8868\u9875\uFF0C\u70B9\u300C\u56FE\u4E66\u7BA1\u7406\u300D\u7684\u767B\u5F55\uFF0C\u586B\u5165\u7535\u8111\u7AEF QCBookLog \u7684\u5730\u5740\uFF081\u20135 \u4E2A\uFF0C\u7528\u82F1\u6587\u5206\u53F7\u5206\u9694\uFF09\u548C 8 \u4F4D\u8BBF\u95EE\u53E3\u4EE4\u3002\u624B\u673A\u9700\u8981\u4E0E\u7535\u8111\u5728\u540C\u4E00\u7F51\u7EDC\u5185\u3002"
      },
      {
        type: "row",
        children: [{ type: "button", label: "\u91CD\u8BD5", actionId: ACTION_REFRESH, primary: true }]
      }
    ];
  }
  let selection = null;
  try {
    selection = await selectBase(cfg);
  } catch (error) {
    selection = { base: cfg.bases[0], source: "error", message: describe(error) };
  }
  const base = selection.base || cfg.bases[0];
  try {
    const countRes = await requestApi(base, cfg.pass, "/api/books/count");
    const summaryRes = await requestApi(base, cfg.pass, "/api/reading/stats/summary?readerId=" + READER_ID);
    const addedRes = await requestApi(
      base,
      cfg.pass,
      "/api/books?page=1&pageSize=6&sortBy=timestamp&sortOrder=DESC&readerId=" + READER_ID
    );
    const recentRes = await requestApi(
      base,
      cfg.pass,
      "/api/books?page=1&pageSize=40&sortBy=last_modified&sortOrder=DESC&readerId=" + READER_ID
    );
    const dailyRes = await requestApi(
      base,
      cfg.pass,
      "/api/reading/stats/daily?readerId=" + READER_ID + "&startDate=" + dateStr(-6) + "&endDate=" + dateStr(0)
    );
    return buildDetailBlocks(countRes, summaryRes, addedRes, recentRes, dailyRes, cfg, selection);
  } catch (error) {
    ctx.log.w("qcbooklog: \u62C9\u53D6\u6570\u636E\u5931\u8D25 " + describe(error));
    try {
      await noteBusinessFailure(cfg);
    } catch (ignored) {
    }
    return [
      {
        type: "text",
        title: "\u65E0\u6CD5\u8FDE\u63A5 QCBookLog",
        body: "\u8BF7\u786E\u8BA4\u7535\u8111\u7AEF\u670D\u52A1\u5DF2\u542F\u52A8\u3001\u624B\u673A\u4E0E\u7535\u8111\u5728\u540C\u4E00\u7F51\u7EDC\uFF0C\u4E14\u8BBF\u95EE\u53E3\u4EE4\u6B63\u786E\u3002\n\u5F53\u524D\u5730\u5740\uFF1A" + base + "\n\u539F\u56E0\uFF1A" + describe(error)
      },
      {
        type: "row",
        children: [
          { type: "button", label: "\u91CD\u8BD5", actionId: ACTION_REFRESH, primary: true },
          { type: "button", label: "\u6253\u5F00\u4E66\u67B6", launch: "surface" }
        ]
      }
    ].concat(addressBlocks(cfg, selection));
  }
}
async function onAction(actionId, value) {
  const cfg = loadConfig();
  if (!cfg.ok) {
    return { type: "showMessage", text: "\u8BF7\u5148\u5728\u63D2\u4EF6\u5217\u8868\u9875\u586B\u5199\u540E\u7AEF\u5730\u5740\u4E0E\u8BBF\u95EE\u53E3\u4EE4" };
  }
  try {
    if (actionId === ACTION_REFRESH) {
      return await refreshUi();
    }
    if (actionId === ACTION_SPEED_TEST) {
      const result = await manualTest(cfg);
      ctx.log.i("qcbooklog: \u624B\u52A8\u6D4B\u901F\u5B8C\u6210\uFF0C\u7F51\u7EDC\u7A97\u53E3 " + result.elapsed + "ms");
      return await refreshUi();
    }
    if (actionId === ACTION_FIX_CURRENT) {
      const current = await selectBase(cfg, { allowProbe: false });
      if (!current.base) return { type: "showMessage", text: "\u8FD8\u6CA1\u6709\u53EF\u7528\u5730\u5740\uFF0C\u65E0\u6CD5\u56FA\u5B9A" };
      saveConfig(cfg.bases, cfg.pass, "fixed", current.base);
      resetAuth();
      return await refreshUi();
    }
    if (actionId === ACTION_MODE_AUTO) {
      saveConfig(cfg.bases, cfg.pass, "auto", "");
      resetAuth();
      return await refreshUi();
    }
    const selected = await selectBase(cfg);
    const base = selected.base || cfg.bases[0];
    if (actionId === ACTION_SCAN_ADD) {
      const result = await scanAndAdd(cfg, base);
      if (result && result.type === "refreshUi") invalidateSelection(cfg);
      return result;
    }
    if (actionId === ACTION_DELETE_BOOK) {
      const result = await deleteBook(cfg, base, value);
      if (result && result.type === "refreshUi") invalidateSelection(cfg);
      return result;
    }
    return { type: "noop" };
  } catch (error) {
    ctx.log.e("qcbooklog onAction(" + actionId + ") \u5931\u8D25: " + describe(error));
    return { type: "showMessage", text: "\u64CD\u4F5C\u5931\u8D25\uFF1A" + describe(error) };
  }
}
async function refreshUi() {
  const root = await detailUi();
  return { type: "refreshUi", nodes: root };
}
async function scanAndAdd(cfg, base) {
  if (typeof ctx.barcode === "undefined" || !ctx.barcode || typeof ctx.barcode.scan !== "function") {
    return { type: "showMessage", text: "\u5F53\u524D\u5E73\u53F0\u4E0D\u652F\u6301\u626B\u7801\uFF0C\u8BF7\u6539\u7528\u7F51\u9875\u7AEF\u6DFB\u52A0\u4E66\u7C4D" };
  }
  let code = null;
  try {
    code = await ctx.barcode.scan(false);
  } catch (error) {
    return { type: "showMessage", text: "\u626B\u7801\u5931\u8D25\uFF1A" + describe(error) };
  }
  if (!code) return { type: "noop" };
  const isbn = String(code).replace(/[^0-9Xx]/g, "");
  if (!isbn) {
    return { type: "showMessage", text: "\u626B\u5230\u7684\u5185\u5BB9\u4E0D\u662F ISBN\uFF1A" + String(code).slice(0, 40) };
  }
  const info = await lookupIsbn(cfg, base, isbn);
  await requestApi(base, cfg.pass, "/api/books", {
    method: "POST",
    body: {
      isbn,
      title: info.title || "ISBN " + isbn,
      author: info.author || "\u672A\u77E5\u4F5C\u8005",
      publisher: info.publisher || "",
      publishYear: info.publishYear
    }
  });
  ctx.log.i("qcbooklog: \u5DF2\u6DFB\u52A0 ISBN " + isbn);
  return await refreshUi();
}
async function lookupIsbn(cfg, base, isbn) {
  try {
    const payload = await requestApi(base, cfg.pass, "/api/isbn-work/isbn/" + encodeURIComponent(isbn));
    const data = payload && payload.data || payload || {};
    const book = data.book || data;
    const rawAuthors = book.authors || book.author;
    return {
      title: String(book.title || "").trim(),
      author: Array.isArray(rawAuthors) ? rawAuthors.join(" / ") : String(rawAuthors || "").trim(),
      publisher: String(book.publisher || "").trim(),
      publishYear: book.publishYear || book.publish_year || void 0
    };
  } catch (error) {
    ctx.log.i("qcbooklog: ISBN " + isbn + " \u67E5\u4E0D\u5230\u4E66\u76EE\u4FE1\u606F\uFF0C\u6309 ISBN \u5165\u5E93");
    return { title: "", author: "", publisher: "" };
  }
}
async function deleteBook(cfg, base, value) {
  const id = parseInt(String(value || ""), 10);
  if (!isFinite(id) || id <= 0) {
    return { type: "showMessage", text: "\u8FD9\u6761\u8BB0\u5F55\u7F3A\u5C11\u4E66\u7C4D\u7F16\u53F7\uFF0C\u65E0\u6CD5\u5220\u9664" };
  }
  await requestApi(base, cfg.pass, "/api/books/" + id, { method: "DELETE" });
  return await refreshUi();
}
async function authState() {
  const cfg = loadConfig();
  if (!cfg.ok) {
    return { state: "loggedOut", accountName: "", message: cfg.reason };
  }
  const selected = await selectBase(cfg, { allowProbe: false });
  const extra = cfg.bases.length > 1 ? "\uFF08\u5171 " + cfg.bases.length + " \u4E2A\u5730\u5740\uFF09" : "";
  return { state: "loggedIn", accountName: (selected.base || cfg.bases[0]) + extra };
}
async function login(inputs, options) {
  const form = inputs || {};
  const intent = options && options.intent || "submit";
  const baseText = String(form[SLOT_BASES] || "").trim();
  const pass = String(form[SLOT_PASS] || "").trim();
  if (intent === "restart") return needForm("", "");
  if (!pass) {
    return needForm("\u5730\u5740\u4E0E\u53E3\u4EE4\u90FD\u4E0D\u80FD\u4E3A\u7A7A", baseText);
  }
  const parsed = baseText ? parseBaseInput(baseText) : { urls: [DEFAULT_BASE], errors: [] };
  if (parsed.errors.length) {
    return needForm("\u5730\u5740\u6709\u95EE\u9898\uFF1A" + parsed.errors.join("\uFF1B"), baseText);
  }
  if (!parsed.urls.length) {
    return needForm("\u81F3\u5C11\u9700\u8981 1 \u4E2A\u6709\u6548\u5730\u5740", baseText);
  }
  const currentMode = readMode();
  if (currentMode.mode === "fixed") {
    if (!currentMode.fixedUrl) {
      return needForm("\u5F53\u524D\u662F\u56FA\u5B9A\u5730\u5740\u6A21\u5F0F\uFF0C\u8BF7\u5148\u56FA\u5B9A\u4E00\u4E2A\u5730\u5740\u6216\u6539\u4E3A\u81EA\u52A8\u9009\u62E9", baseText);
    }
    if (parsed.urls.indexOf(currentMode.fixedUrl) < 0) {
      return needForm("\u56FA\u5B9A\u5730\u5740 " + currentMode.fixedUrl + " \u4E0D\u5728\u65B0\u5217\u8868\u4E2D\uFF0C\u8BF7\u6539\u4E3A\u81EA\u52A8\u9009\u62E9\u6216\u91CD\u65B0\u56FA\u5B9A", baseText);
    }
  }
  const revision = revisionOf(parsed.urls, pass);
  const probes = await Promise.all(parsed.urls.map(async function(base) {
    try {
      const rtt = await probeOnce(base, pass, 3e3);
      return { base, ok: true, rtt };
    } catch (error) {
      return { base, ok: false, error: describe(error) };
    }
  }));
  const usable = currentMode.mode === "fixed" ? probes.filter(function(item) {
    return item.ok && item.base === currentMode.fixedUrl;
  }) : probes.filter(function(item) {
    return item.ok;
  });
  if (!usable.length) {
    const detail = probes.map(function(item) {
      return item.base + "\uFF1A" + (item.ok ? "\u53EF\u7528" : item.error);
    }).join("\n");
    return needForm("\u8FDE\u63A5\u5931\u8D25\uFF1A\n" + detail, baseText);
  }
  const failed = probes.filter(function(item) {
    return !item.ok;
  });
  if (failed.length) {
    ctx.log.w("qcbooklog: \u4EE5\u4E0B\u5730\u5740\u672A\u901A\u8FC7\u6821\u9A8C\uFF0C\u5DF2\u4FDD\u7559\u914D\u7F6E\u5185\uFF1A" + failed.map(function(item) {
      return item.base + "\uFF08" + item.error + "\uFF09";
    }).join("\uFF1B"));
  }
  saveConfig(parsed.urls, pass, currentMode.mode, currentMode.fixedUrl);
  if (currentMode.mode !== "fixed") {
    rememberProbe({ bases: parsed.urls, pass, revision }, probes);
  }
  resetAuth();
  ctx.log.i("qcbooklog: \u5DF2\u4FDD\u5B58 " + parsed.urls.length + " \u4E2A\u5730\u5740\uFF0C\u6A21\u5F0F " + currentMode.mode + "\uFF0C\u53EF\u7528 " + usable.length + " \u4E2A\uFF08\u914D\u7F6E " + revision + "\uFF09");
  return { type: "success" };
}
function needForm(message, baseValue) {
  return {
    type: "needInput",
    prompt: message ? "\u8FDE\u63A5 QCBookLog \xB7 " + message : "\u8FDE\u63A5\u7535\u8111\u4E0A\u7684 QCBookLog",
    fields: [
      {
        name: SLOT_BASES,
        displayName: "\u540E\u7AEF\u5730\u5740",
        secret: false,
        hint: "\u53EF\u586B 1\u2013" + MAX_BASES + " \u4E2A\uFF0C\u7528\u82F1\u6587\u5206\u53F7\u5206\u9694\uFF0C\u5982 http://192.168.1.10:3000;http://192.168.1.11:3000\u3002\u9ED8\u8BA4 " + DEFAULT_BASE + "\uFF1BAndroid \u8BF7\u586B\u7535\u8111\u7684\u5C40\u57DF\u7F51\u5730\u5740" + (baseValue ? "\uFF08\u5F53\u524D\uFF1A" + baseValue + "\uFF09" : "")
      },
      {
        name: SLOT_PASS,
        displayName: "\u8BBF\u95EE\u53E3\u4EE4",
        secret: true,
        hint: "\u7535\u8111\u7AEF\u663E\u793A\u7684\u5927\u5199 8 \u4F4D\u53E3\u4EE4"
      }
    ]
  };
}
async function logout() {
  ctx.credentials.clear();
  clearSelection();
  resetAuth();
  return { type: "showMessage", text: "\u5DF2\u6E05\u9664 QCBookLog \u914D\u7F6E" };
}
async function fetch() {
  return { status: "empty", reason: "\u56FE\u4E66\u6570\u636E\u7531 QCBookLog \u76F4\u8FDE\u8BFB\u53D6" };
}
async function health() {
  const cfg = loadConfig();
  if (!cfg.ok) return { status: "unavailable", message: cfg.reason };
  try {
    const selected = await selectBase(cfg, { budgetMs: 1800 });
    const usable = ["single", "cache", "probe", "fixed"].indexOf(selected.source) >= 0;
    if (!usable) {
      return { status: "unavailable", message: selected.message || "\u5730\u5740\u6682\u4E0D\u53EF\u7528" };
    }
    return {
      status: "healthy",
      message: selected.rtt ? selected.base + " \xB7 " + selected.rtt + " ms" : selected.base
    };
  } catch (error) {
    return { status: "unavailable", message: describe(error) };
  }
}
async function headerUi() {
  const cfg = loadConfig();
  if (!cfg.ok) return [];
  const openCard = {
    id: "open-shelf",
    title: "\u6253\u5F00\u4E66\u67B6",
    icon: "book",
    value: "\u4E66\u67B6",
    caption: "QCBookLog",
    tone: "PRIMARY",
    launch: "surface"
  };
  try {
    const selected = await selectBase(cfg, { allowProbe: false });
    const base = selected.base || cfg.bases[0];
    const res = await requestApi(base, cfg.pass, "/api/books/count");
    const count = Number(res && res.count) || 0;
    return [
      {
        id: "book-count",
        title: "\u85CF\u4E66\u6570\u91CF",
        icon: "book",
        value: String(count),
        caption: "\u672C",
        tone: "DEFAULT"
      },
      openCard
    ];
  } catch (error) {
    ctx.log.w("qcbooklog: \u8BFB\u53D6\u9876\u680F\u5361\u7247\u5931\u8D25 " + describe(error));
    return [openCard];
  }
}
async function webPage(options) {
  const cfg = loadConfig();
  if (!cfg.ok) return null;
  const budget = Number(options && options.budgetMs);
  if (Number.isFinite(budget) && budget <= 0) return null;
  const selected = await selectBase(cfg, {
    budgetMs: Number.isFinite(budget) ? budget : 0
  });
  return selected.base ? { external: selected.base } : null;
}
export {
  authState,
  detailUi,
  fetch,
  headerUi,
  health,
  login,
  logout,
  onAction,
  webPage
};
