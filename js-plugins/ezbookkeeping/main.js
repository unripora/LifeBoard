// ezbookkeeping/account-category.ts
var RULES = [
  {
    category: 5,
    keywords: ["\u623F\u8D37", "\u8F66\u8D37", "\u8D37\u6B3E", "\u52A9\u5B66\u8D37", "\u7ECF\u8425\u8D37", "\u6D88\u8D39\u8D37", "\u8D1F\u503A", "\u6B20\u6B3E", "\u501F\u6B3E"]
  },
  {
    category: 6,
    keywords: ["\u501F\u51FA", "\u501F\u7ED9", "\u5E94\u6536", "\u5F85\u62A5\u9500", "\u62A5\u9500", "\u62BC\u91D1", "\u4EE3\u57AB", "\u9884\u4ED8"]
  },
  {
    category: 9,
    keywords: ["\u5B9A\u671F", "\u5B58\u5355", "\u6574\u5B58", "\u96F6\u5B58", "\u5B58\u672C\u53D6\u606F", "\u6559\u80B2\u50A8\u84C4", "\u7ED3\u6784\u6027\u5B58\u6B3E"]
  },
  {
    category: 7,
    keywords: [
      "\u4F59\u989D\u5B9D",
      "\u4F59\u5229\u5B9D",
      "\u96F6\u94B1\u901A",
      "\u5C0F\u91D1\u5E93",
      "\u671D\u671D\u5B9D",
      "\u5E73\u5B89\u76C8",
      "\u57FA\u91D1",
      "\u80A1\u7968",
      "\u8BC1\u5238",
      "\u56FD\u503A",
      "\u503A\u5238",
      "\u7406\u8D22",
      "\u9EC4\u91D1",
      "\u8D35\u91D1\u5C5E",
      "\u671F\u8D27",
      "reits",
      "etf",
      "qdii",
      "fof",
      "\u6295\u8D44",
      "\u4E07\u80FD\u9669",
      "\u5206\u7EA2\u9669"
    ]
  },
  {
    category: 3,
    keywords: ["\u4FE1\u7528\u5361", "\u82B1\u5457", "\u767D\u6761", "\u6708\u4ED8", "\u552F\u54C1\u82B1", "\u5206\u671F\u4E50"]
  },
  {
    category: 2,
    keywords: ["\u501F\u8BB0", "\u50A8\u84C4\u5361", "\u94F6\u884C\u5361"]
  },
  {
    category: 8,
    keywords: ["\u5B58\u6298", "\u50A8\u84C4", "\u4E8C\u7C7B\u6237", "\u4E8C\u7C7B\u8D26\u6237", "\u6D3B\u671F"]
  },
  {
    category: 2,
    keywords: ["\u94F6\u884C"]
  },
  {
    category: 4,
    keywords: [
      "\u652F\u4ED8\u5B9D",
      "\u5FAE\u4FE1",
      "\u96F6\u94B1",
      "qq",
      "\u4E91\u95EA\u4ED8",
      "\u6570\u5B57\u4EBA\u6C11\u5E01",
      "\u94B1\u5305",
      "\u4F59\u989D",
      "\u4EA4\u901A\u5361",
      "\u516C\u4EA4\u5361",
      "\u6821\u56ED\u5361",
      "\u996D\u5361",
      "\u8BDD\u8D39",
      "\u52A0\u6CB9\u5361",
      "\u8D2D\u7269\u5361",
      "\u4F1A\u5458\u5361",
      "\u50A8\u503C",
      "\u6E38\u620F",
      "paypal",
      "\u82CF\u5B81",
      "\u4EAC\u4E1C"
    ]
  },
  {
    category: 1,
    keywords: ["\u73B0\u91D1", "\u5907\u7528\u91D1", "\u4FDD\u9669\u67DC", "\u7EB8\u5E01", "\u786C\u5E01"]
  }
];
function normalize(name) {
  return (name ?? "").replace(/\s+/g, "").toLowerCase();
}
function accountCategoryOf(name) {
  const text = normalize(name);
  if (!text) return 1;
  for (const rule of RULES) {
    for (const keyword of rule.keywords) {
      if (text.includes(keyword)) return rule.category;
    }
  }
  return 1;
}
function accountCategoryOfKind(name, kind) {
  switch (kind) {
    case "credit":
      return 3;
    case "receivable":
      return 6;
    case "payable":
      return 5;
    default:
      return accountCategoryOf(name);
  }
}

// ezbookkeeping/eb-api.ts
var EbAuthError = class extends Error {
};
function messageOf(error) {
  if (error && typeof error === "object" && "message" in error) {
    return String(error.message);
  }
  return String(error);
}
function unwrap(json) {
  const envelope = json;
  if (!envelope || envelope.success !== true) {
    throw new Error(envelope?.errorMessage || envelope?.errorCode || "ezBookkeeping \u8FD4\u56DE\u5F02\u5E38");
  }
  return envelope.result;
}
async function requestJson(baseUrl, timezone, token, method, path, body) {
  const root = baseUrl.replace(/\/+$/, "");
  const headers = { "X-Timezone-Name": timezone };
  if (token) headers.Authorization = `Bearer ${token}`;
  let response;
  try {
    response = await ctx.http.request(
      method,
      root + path,
      body === void 0 ? null : JSON.stringify(body),
      { headers, timeoutMs: 15e3, contentType: "application/json" }
    );
  } catch (error) {
    const kind = ctx.http.lastError();
    throw new Error(
      kind === "connect" || kind === "dns" ? "\u8FDE\u63A5\u4E0D\u4E0A ezBookkeeping\uFF08\u8BF7\u68C0\u67E5\u5730\u5740\u3001\u7AEF\u53E3\u4E0E\u5C40\u57DF\u7F51\u8FDE\u901A\u6027\uFF09" : `\u8BF7\u6C42 ezBookkeeping \u5931\u8D25\uFF1A${messageOf(error)}`
    );
  }
  if (response.status === 401 || response.status === 403) {
    throw new EbAuthError("ezBookkeeping \u62D2\u7EDD\u4E86\u8BBF\u95EE\uFF0C\u767B\u5F55\u5DF2\u5931\u6548\uFF0C\u8BF7\u91CD\u65B0\u767B\u5F55");
  }
  if (!response.ok) {
    const bodyText = (response.body ?? "").substring(0, 120);
    throw new Error(`ezBookkeeping \u8FD4\u56DE HTTP ${response.status}${bodyText ? `\uFF1A${bodyText}` : ""}`);
  }
  let json = response.json;
  if (json === null) {
    try {
      json = JSON.parse(response.body);
    } catch {
      throw new Error("ezBookkeeping \u54CD\u5E94\u4E0D\u662F\u6709\u6548 JSON");
    }
  }
  return unwrap(json);
}
async function loginWithPassword(baseUrl, timezone, loginName, password) {
  const result = await requestJson(baseUrl, timezone, "", "POST", "/api/authorize.json", {
    loginName,
    password
  });
  const token = String(result?.token ?? "");
  if (!token) throw new Error("\u767B\u5F55\u54CD\u5E94\u7F3A\u5C11 token");
  return { token, need2FA: result?.need2FA === true };
}
async function loginTwoFactor(baseUrl, timezone, pendingToken, passcode) {
  const result = await requestJson(baseUrl, timezone, pendingToken, "POST", "/api/2fa/authorize.json", {
    passcode
  });
  const token = String(result?.token ?? "");
  if (!token) throw new Error("\u4E24\u6B65\u9A8C\u8BC1\u54CD\u5E94\u7F3A\u5C11 token");
  return token;
}
function toCategory(raw) {
  return {
    id: String(raw.id ?? ""),
    name: (raw.name ?? "").trim(),
    type: Number(raw.type ?? 0),
    children: (raw.subCategories ?? []).map(toCategory)
  };
}
function createClient(cfg) {
  function request(method, path, body) {
    return requestJson(cfg.baseUrl, cfg.timezone, cfg.token, method, path, body);
  }
  return {
    async version() {
      const result = await request("GET", "/api/v1/systems/version.json");
      return result?.version ?? "unknown";
    },
    async accounts() {
      const result = await request("GET", "/api/v1/accounts/list.json");
      const flat = [];
      const visit = (list) => {
        for (const item of list) {
          const id = String(item.id ?? "");
          const name = (item.name ?? "").trim();
          if (id && name) flat.push({ id, name, hidden: item.hidden === true });
          if (item.subAccounts && item.subAccounts.length > 0) visit(item.subAccounts);
        }
      };
      visit(result ?? []);
      return flat;
    },
    async createAccount(name, options) {
      const code = (options?.currency ?? "").trim().toUpperCase();
      const result = await request("POST", "/api/v1/accounts/add.json", {
        name,
        // 有账户镜像时按镜像类型归类；否则按名称宽松匹配，兜底「现金」
        category: options?.category ?? accountCategoryOf(name),
        type: 1,
        icon: "1",
        iconType: 0,
        color: "1976D2",
        currency: /^[A-Z]{3}$/.test(code) ? code : "CNY"
      });
      const id = String(result?.id ?? "");
      if (!id) throw new Error(`\u65B0\u5EFA\u8D26\u6237\u300C${name}\u300D\u5931\u8D25\uFF1A\u54CD\u5E94\u7F3A\u5C11 id`);
      return id;
    },
    async categories() {
      const result = await request(
        "GET",
        "/api/v1/transaction/categories/list.json?type=0"
      );
      const flat = [];
      for (const key of Object.keys(result ?? {})) {
        for (const item of result?.[key] ?? []) {
          flat.push(toCategory(item));
        }
      }
      return flat;
    },
    async createCategory(type, name, parentId) {
      const result = await request("POST", "/api/v1/transaction/categories/add.json", {
        name,
        type,
        parentId: parentId || "0",
        // 图标是数值 id（≥1），不是图标名；1 是内置图标表的第一项
        icon: "1",
        iconType: 0,
        color: "1976D2"
      });
      const id = String(result?.id ?? "");
      if (!id) throw new Error(`\u65B0\u5EFA\u5206\u7C7B\u300C${name}\u300D\u5931\u8D25\uFF1A\u54CD\u5E94\u7F3A\u5C11 id`);
      return id;
    },
    async addTransaction(body) {
      const result = await request("POST", "/api/v1/transactions/add.json", body);
      return String(result?.id ?? "");
    },
    async modifyTransaction(body) {
      await request("POST", "/api/v1/transactions/modify.json", body);
    },
    async recentTransactions(page, count) {
      const query = `/api/v1/transactions/list.json?count=${count}&page=${page}&trim_account=true&trim_category=true&trim_tag=true`;
      const result = await request("GET", query);
      const items = (result?.items ?? []).map((item) => ({
        id: String(item.id ?? ""),
        time: Number(item.time ?? 0),
        comment: item.comment ?? ""
      }));
      return { items, hasMore: items.length >= count };
    }
  };
}

// shared-src/bills/mapping.ts
var TYPE_MAP = {
  Expend: { txType: 3, categoryType: 2, marker: "" },
  ExpendReimbursement: { txType: 3, categoryType: 2, marker: "[\u62A5\u9500]" },
  ExpendLending: { txType: 3, categoryType: 2, marker: "[\u501F\u51FA]" },
  ExpendRepayment: { txType: 3, categoryType: 2, marker: "[\u8FD8\u6B3E]" },
  Income: { txType: 2, categoryType: 1, marker: "" },
  IncomeReimbursement: { txType: 2, categoryType: 1, marker: "[\u62A5\u9500]" },
  IncomeLending: { txType: 2, categoryType: 1, marker: "[\u501F\u5165]" },
  IncomeRepayment: { txType: 2, categoryType: 1, marker: "[\u8FD8\u6B3E]" },
  IncomeRefund: { txType: 2, categoryType: 1, marker: "[\u9000\u6B3E]" },
  Transfer: { txType: 4, categoryType: 3, marker: "[\u8F6C\u8D26]" }
};
function mapBillType(raw) {
  return TYPE_MAP[(raw ?? "").trim()] ?? { txType: 3, categoryType: 2, marker: "[\u672A\u77E5\u7C7B\u578B]" };
}
function sourceAccountName(data) {
  const mapping = mapBillType(data.type);
  if (mapping.txType === 2) return data.accountNameTo || data.accountNameFrom;
  return data.accountNameFrom || data.accountNameTo;
}
function destinationAccountName(data) {
  if (mapBillType(data.type).txType !== 4) return "";
  return data.accountNameTo || data.accountNameFrom;
}
function splitCategory(cateName) {
  const text = (cateName ?? "").trim();
  if (!text) return { parent: "", child: "" };
  const index = text.search(/[-/]/);
  if (index <= 0) return { parent: text, child: "" };
  return {
    parent: text.substring(0, index).trim(),
    child: text.substring(index + 1).trim()
  };
}
function toCents(money) {
  return Math.max(0, Math.round(money * 100));
}
function toSeconds(timeMs) {
  return Math.floor(timeMs / 1e3);
}
var COMMENT_MAX = 255;
function billMarker(billId) {
  return `#aa:${billId}`;
}
var MARKER_PATTERN = /#aa:(\d+)/;
function parseBillMarker(comment) {
  const match = MARKER_PATTERN.exec(comment ?? "");
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) && value > 0 ? value : null;
}
function buildComment(data) {
  const mapping = mapBillType(data.type);
  const parts = [];
  const subject = [data.shopName, data.shopItem].filter((v) => v.length > 0).join(" ");
  if (subject) parts.push(subject);
  if (data.remark) parts.push(data.remark);
  if (data.tags) parts.push(`\u6807\u7B7E:${data.tags}`);
  if (Math.abs(data.fee) >= 5e-3) {
    parts.push(`\u624B\u7EED\u8D39 ${data.fee.toFixed(2)}`);
  }
  const body = `${mapping.marker}${parts.join(" | ")}`.trim();
  const suffix = ` ${billMarker(data.billId)}`;
  const room = COMMENT_MAX - suffix.length;
  if (body.length <= room) return body + suffix;
  return body.substring(0, Math.max(0, room)).trimEnd() + suffix;
}
var TZ_OFFSETS = {
  UTC: 0,
  "Etc/UTC": 0,
  "Asia/Shanghai": 480,
  "Asia/Chongqing": 480,
  "Asia/Hong_Kong": 480,
  "Asia/Taipei": 480,
  "Asia/Singapore": 480,
  "Asia/Tokyo": 540,
  "Asia/Seoul": 540,
  "Europe/London": 0,
  "Europe/Berlin": 60,
  "America/New_York": -300,
  "America/Los_Angeles": -480
};
function utcOffsetOf(timezone) {
  const text = (timezone ?? "").trim();
  if (!text) return 480;
  const known = TZ_OFFSETS[text];
  if (typeof known === "number") return known;
  const explicit = /^(?:UTC|GMT)?([+-])(\d{1,2})(?::?(\d{2}))?$/i.exec(text);
  if (explicit) {
    const sign = explicit[1] === "-" ? -1 : 1;
    const hours = Number(explicit[2]);
    const minutes = Number(explicit[3] ?? "0");
    const total = sign * (hours * 60 + minutes);
    return Math.max(-720, Math.min(840, total));
  }
  return 480;
}

// shared-src/bills/contract.ts
var RECORD_ID_PREFIX = "aa-";

// shared-src/accounts/contract.ts
var ACCOUNTS_KEY = "accounts";
var ACCOUNTS_SCHEMA = 1;

// ezbookkeeping/eb-state.ts
var STATE_FILE = "sync-state.json";
var STATE_VERSION = 2;
var MAX_PENDING = 200;
var MAX_SKIPPED = 50;
var MAX_PENDING_ATTEMPTS = 3;
var MAX_CHANGED = 50;
var MAX_BILL_MAP = 2e4;
function emptyState() {
  return {
    version: STATE_VERSION,
    consumedSeq: 0,
    datasetSeq: 0,
    reconciledAt: 0,
    bills: {},
    pending: [],
    skipped: [],
    changed: {},
    unresolved: { accounts: [], categories: [] },
    lastRun: { at: 0, pushed: 0, skipped: 0, changed: 0, failed: 0, message: "" },
    logs: []
  };
}
function loadState() {
  try {
    const text = ctx.files.read(STATE_FILE);
    if (!text) return emptyState();
    const parsed = JSON.parse(text);
    const base = emptyState();
    return {
      ...base,
      ...parsed,
      version: STATE_VERSION,
      bills: parsed.bills ?? {},
      // 老状态没有 attempts/skipped/changed：就地升级，不丢 pending
      pending: (parsed.pending ?? []).map((item) => ({
        ...item,
        attempts: typeof item.attempts === "number" ? item.attempts : 0
      })),
      skipped: parsed.skipped ?? [],
      changed: parsed.changed ?? {},
      unresolved: parsed.unresolved ?? base.unresolved,
      lastRun: parsed.lastRun ?? base.lastRun,
      logs: parsed.logs ?? []
    };
  } catch {
    return emptyState();
  }
}
function saveState(state) {
  const started = Date.now();
  const text = JSON.stringify(state);
  ctx.files.write(STATE_FILE, text);
  const cost = Date.now() - started;
  if (cost >= 50) {
    logLine(state, "w", `\u72B6\u6001\u843D\u76D8\u8017\u65F6 ${cost}ms\uFF08${Math.round(text.length / 1024)}KB\uFF09\uFF0C\u8D85\u8FC7 50ms \u9A8C\u6536\u7EBF`);
  }
}
function resetState() {
  saveState(emptyState());
}
function logLine(state, level, text) {
  state.logs.unshift({ at: Date.now(), level, text });
  state.logs = state.logs.slice(0, 30);
  try {
    if (level === "e") ctx.log.e("ezbookkeeping", text);
    else if (level === "w") ctx.log.w("ezbookkeeping", text);
    else ctx.log.i("ezbookkeeping", text);
  } catch {
  }
}
function describe(error) {
  if (error && typeof error === "object" && "message" in error) {
    return String(error.message);
  }
  return String(error);
}
function findPending(state, billId) {
  return state.pending.find((item) => item.bill.billId === billId) ?? null;
}
function addSkipped(state, billId, kind, reason) {
  state.skipped = state.skipped.filter((item) => item.billId !== billId);
  state.skipped.unshift({ billId, kind, reason, at: Date.now() });
  if (state.skipped.length > MAX_SKIPPED) {
    state.skipped = state.skipped.slice(0, MAX_SKIPPED);
  }
}
function removeSkipped(state, billId) {
  const index = state.skipped.findIndex((item) => item.billId === billId);
  if (index < 0) return null;
  return state.skipped.splice(index, 1)[0];
}
function noteChanged(state, billId, revision) {
  state.changed[String(billId)] = { revision, at: Date.now() };
  const keys = Object.keys(state.changed);
  if (keys.length <= MAX_CHANGED) return;
  const ordered = keys.map((key) => ({ key, at: state.changed[key].at })).sort((a, b) => a.at - b.at);
  for (const item of ordered.slice(0, keys.length - MAX_CHANGED)) {
    delete state.changed[item.key];
  }
}
function removeChanged(state, billId) {
  const key = String(billId);
  if (!(key in state.changed)) return false;
  delete state.changed[key];
  return true;
}
function keepOrExhaust(state, item, reason, bucket) {
  item.attempts += 1;
  item.reason = reason;
  if (item.attempts >= MAX_PENDING_ATTEMPTS) {
    addSkipped(state, item.bill.billId, "retry-exhausted", reason);
    logLine(state, "w", `\u8D26\u5355 ${item.bill.billId} \u8FDE\u7EED\u5931\u8D25 ${item.attempts} \u6B21\uFF0C\u5DF2\u8F6C\u5165\u300C\u5DF2\u8DF3\u8FC7\u300D`);
    return;
  }
  bucket.push(item);
}
function noteUnresolved(state, reason) {
  const account = /账户/.test(reason);
  const target = account ? state.unresolved.accounts : state.unresolved.categories;
  if (!target.includes(reason) && target.length < 20) target.push(reason);
}
function pruneBills(state) {
  const keys = Object.keys(state.bills);
  if (keys.length <= MAX_BILL_MAP) return;
  const ordered = keys.map((key) => ({ key, time: state.bills[key].timeSec })).sort((a, b) => a.time - b.time);
  const drop = ordered.slice(0, keys.length - MAX_BILL_MAP + Math.floor(MAX_BILL_MAP / 10));
  for (const item of drop) delete state.bills[item.key];
}

// ezbookkeeping/eb-dataset.ts
var PROVIDER_ID = "com.lifeboard.plugin.autoaccounting";
var DATASET_KEY = "bills";
var DATASET_SCHEMA = 1;
var QUERY_LIMIT = 200;
var SCAN_MAX_PAGES = 100;
var DatasetNotGrantedError = class extends Error {
};
var DatasetMissingError = class extends Error {
};
function queryPage(afterSeq) {
  try {
    return ctx.dataset.query({
      provider: PROVIDER_ID,
      key: DATASET_KEY,
      schema: DATASET_SCHEMA,
      afterSeq,
      limit: QUERY_LIMIT
    });
  } catch (error) {
    const message = describe(error);
    if (message.includes("DATASET_NOT_GRANTED")) {
      throw new DatasetNotGrantedError(
        "\u5C1A\u672A\u6388\u6743\u8BFB\u53D6\u81EA\u52A8\u8BB0\u8D26\u6570\u636E\uFF1A\u8BF7\u5230\u63D2\u4EF6\u8BE6\u60C5\u300C\u8BBE\u7F6E \u2192 \u6570\u636E\u5171\u4EAB\u300D\u6388\u6743\u540E\u91CD\u8BD5"
      );
    }
    if (message.includes("DATASET_NOT_FOUND")) {
      throw new DatasetMissingError(
        "\u672A\u627E\u5230\u81EA\u52A8\u8BB0\u8D26\u6570\u636E\uFF1B\u81EA\u52A8\u8BB0\u8D26\u6570\u636E\u6E90\u63D2\u4EF6\u53EA\u5728\u624B\u673A\u7AEF\u53D1\u5E03\u6570\u636E\u96C6\uFF0C\u8BF7\u5148\u5728\u624B\u673A\u4E0A\u5B89\u88C5\u5E76\u53D1\u5E03"
      );
    }
    throw new Error(`\u8BFB\u53D6\u6570\u636E\u96C6\u5931\u8D25\uFF1A${message}`);
  }
}
function asBill(data) {
  const bill = data;
  if (!bill || typeof bill.billId !== "number") return null;
  return bill;
}
function billIdOfRecord(record) {
  const bill = asBill(record.data);
  if (bill) return bill.billId;
  if (record.id.startsWith(RECORD_ID_PREFIX)) {
    const value = Number(record.id.substring(RECORD_ID_PREFIX.length));
    return Number.isFinite(value) && value > 0 ? value : null;
  }
  return null;
}
function scanDataset(visit) {
  let afterSeq = 0;
  let scanned = 0;
  let pages = 0;
  while (pages < SCAN_MAX_PAGES) {
    pages++;
    const page = queryPage(afterSeq);
    for (const record of page.records) {
      scanned++;
      visit(record);
    }
    if (!page.hasMore) return { scanned, truncated: false };
    afterSeq = Math.max(afterSeq, page.nextSeq);
  }
  return { scanned, truncated: true };
}
function findLatestBills(ids) {
  const latest = /* @__PURE__ */ new Map();
  if (ids.size === 0) return latest;
  scanDataset((record) => {
    const billId = billIdOfRecord(record);
    if (billId === null || !ids.has(billId)) return;
    const bill = asBill(record.data);
    if (bill) latest.set(billId, bill);
  });
  return latest;
}
function findLatestBill(billId) {
  return findLatestBills(/* @__PURE__ */ new Set([billId])).get(billId) ?? null;
}
function readAccountMirror() {
  const accounts = [];
  let afterSeq = 0;
  let pages = 0;
  while (pages < SCAN_MAX_PAGES) {
    pages++;
    let page;
    try {
      page = ctx.dataset.query({
        provider: PROVIDER_ID,
        key: ACCOUNTS_KEY,
        schema: ACCOUNTS_SCHEMA,
        afterSeq,
        limit: QUERY_LIMIT
      });
    } catch (error) {
      const message = describe(error);
      if (message.includes("DATASET_NOT_GRANTED") || message.includes("DATASET_NOT_FOUND") || message.includes("DATASET_NOT_DECLARED") || message.includes("DATASET_SCHEMA_MISMATCH")) {
        return null;
      }
      throw new Error(`\u8BFB\u53D6\u8D26\u6237\u6E05\u5355\u5931\u8D25\uFF1A${message}`);
    }
    for (const record of page.records) {
      const account = record.data;
      const name = (account?.name ?? "").trim();
      if (account && name) accounts.push({ ...account, name });
    }
    if (!page.hasMore) return { accounts, truncated: false };
    afterSeq = Math.max(afterSeq, page.nextSeq);
  }
  return { accounts, truncated: true };
}
function collectAccountNames() {
  const names = /* @__PURE__ */ new Set();
  const result = scanDataset((record) => {
    const bill = asBill(record.data);
    if (!bill) return;
    const from = (sourceAccountName(bill) ?? "").trim();
    const to = (destinationAccountName(bill) ?? "").trim();
    if (from) names.add(from);
    if (to) names.add(to);
  });
  return { names: [...names].sort(), scanned: result.scanned, truncated: result.truncated };
}

// ezbookkeeping/eb-push.ts
var CategoryIndex = class {
  constructor(client, categories) {
    this.client = client;
    this.byName = /* @__PURE__ */ new Map();
    this.tops = categories;
    for (const node of categories) {
      this.byName.set(this.key(node.type, node.name), node);
    }
  }
  key(type, name) {
    return `${type}:${name}`;
  }
  find(type, name) {
    const target = (name ?? "").trim();
    if (!target) return null;
    const top = this.byName.get(this.key(type, target));
    if (top) return top;
    for (const node of this.byName.values()) {
      if (node.type !== type) continue;
      const child = node.children.find((item) => item.name === target);
      if (child) return child;
    }
    return null;
  }
  firstOf(type) {
    return this.tops.find((node) => node.type === type) ?? null;
  }
  /**
   * 解析分类名（`父-子`）。
   *
   * ezBookkeeping 的交易**只能挂二级分类**，不能直接用一级分类。
   * 所以这里始终返回子分类：没写子类时用「其他」，缺失时自动创建。
   */
  async resolve(type, cateName, fallbackName, dryRun = false) {
    const parts = splitCategory(cateName);
    const wanted = parts.parent === "\u5176\u4ED6" || parts.parent === "\u5176\u5B83" ? "" : parts.parent;
    if (!wanted) return this.fallback(type, fallbackName, dryRun);
    let parent = this.byName.get(this.key(type, wanted)) ?? null;
    if (!parent) {
      if (dryRun) return "dry-run-category";
      try {
        const id = await this.client.createCategory(type, wanted, "");
        parent = { id, name: wanted, type, children: [] };
        this.byName.set(this.key(type, wanted), parent);
      } catch (error) {
        throw new Error(`\u521B\u5EFA\u5206\u7C7B\u300C${wanted}\u300D\u5931\u8D25\uFF1A${describe(error)}`);
      }
    }
    return this.ensureChild(type, parent, parts.child, dryRun);
  }
  /** 保证返回一个可用的二级分类；没有子类名时用「其他」 */
  async ensureChild(type, parent, childName, dryRun) {
    const wanted = (childName ?? "").trim() || "\u5176\u4ED6";
    const child = parent.children.find((item) => item.name === wanted);
    if (child) return child.id;
    if (dryRun) return "dry-run-category";
    try {
      const id = await this.client.createCategory(type, wanted, parent.id);
      parent.children.push({ id, name: wanted, type, children: [] });
      return id;
    } catch (error) {
      throw new Error(`\u521B\u5EFA\u5206\u7C7B\u300C${parent.name}-${wanted}\u300D\u5931\u8D25\uFF1A${describe(error)}`);
    }
  }
  /** 默认分类：按名字找，找不到用该类型第一个；同样必须落到二级分类 */
  async fallback(type, fallbackName, dryRun) {
    const named = fallbackName ? this.find(type, fallbackName) : null;
    let node = named ?? this.firstOf(type);
    if (!node) {
      if (dryRun) return "dry-run-category";
      const topName = type === 3 ? "\u8F6C\u8D26" : "\u5176\u4ED6";
      const id = await this.client.createCategory(type, topName, "");
      node = { id, name: topName, type, children: [] };
      this.tops.push(node);
      this.byName.set(this.key(type, topName), node);
    }
    if (!this.tops.some((top) => top.id === node.id)) return node.id;
    return this.ensureChild(type, node, "\u5176\u4ED6", dryRun);
  }
};
var AccountIndex = class {
  constructor(accounts) {
    this.index = /* @__PURE__ */ new Map();
    for (const item of accounts) {
      if (!this.index.has(item.name)) this.index.set(item.name, item.id);
    }
  }
  async resolve(client, name, fallbackName, dryRun) {
    const target = (name ?? "").trim();
    const fallback = (fallbackName ?? "").trim();
    const wanted = target || fallback || "\u73B0\u91D1";
    const existed = this.index.get(wanted);
    if (existed) return existed;
    if (dryRun) return "dry-run-account";
    const id = await client.createAccount(wanted);
    this.index.set(wanted, id);
    return id;
  }
};
function avoidSecond(base, used) {
  let value = base;
  while (used.has(value)) {
    value++;
    if (value - base > 60) return null;
  }
  return value;
}
async function buildTransaction(bill, push, override = {}, avoidConflicts = true) {
  const mapping = mapBillType(bill.type);
  const accountName = sourceAccountName(bill);
  let sourceId;
  if (override.sourceAccountId) {
    sourceId = override.sourceAccountId;
  } else {
    try {
      sourceId = await push.accounts.resolve(
        push.client,
        accountName,
        push.defaults.account,
        push.dryRun
      );
    } catch (error) {
      return { ok: false, reason: `\u8D26\u6237\u5904\u7406\u5931\u8D25\uFF1A${describe(error)}` };
    }
  }
  let destinationId;
  if (mapping.txType === 4) {
    if (override.destinationAccountId) {
      destinationId = override.destinationAccountId;
    } else {
      const destName = destinationAccountName(bill);
      try {
        destinationId = await push.accounts.resolve(
          push.client,
          destName,
          push.defaults.account,
          push.dryRun
        );
      } catch (error) {
        return { ok: false, reason: `\u8F6C\u5165\u8D26\u6237\u5904\u7406\u5931\u8D25\uFF1A${describe(error)}` };
      }
    }
    if (destinationId === sourceId) {
      return { ok: true, skipped: true, reason: "\u8F6C\u51FA\u4E0E\u8F6C\u5165\u8D26\u6237\u76F8\u540C\uFF0C\u5DF2\u8DF3\u8FC7" };
    }
  }
  let categoryId;
  if (override.categoryId) {
    categoryId = override.categoryId;
  } else {
    try {
      if (mapping.txType === 4) {
        categoryId = await push.categories.resolve(3, bill.cateName, "", push.dryRun);
      } else {
        const fallback = mapping.categoryType === 1 ? push.defaults.incomeCategory : push.defaults.expenseCategory;
        categoryId = await push.categories.resolve(
          mapping.categoryType,
          bill.cateName,
          fallback,
          push.dryRun
        );
      }
    } catch (error) {
      return { ok: false, reason: describe(error) };
    }
  }
  const cents = toCents(bill.money);
  if (cents <= 0) return { ok: false, reason: "\u91D1\u989D\u4E3A 0" };
  const baseTime = toSeconds(bill.time);
  const timeSec = avoidConflicts ? avoidSecond(baseTime, push.usedSeconds) : baseTime;
  if (timeSec === null) return { ok: false, reason: "\u540C\u4E00\u79D2\u7684\u4EA4\u6613\u8FC7\u591A\uFF08\u987A\u5EF6 60 \u79D2\u4ECD\u51B2\u7A81\uFF09" };
  const body = {
    type: mapping.txType,
    categoryId,
    time: timeSec,
    utcOffset: utcOffsetOf(ctx.credentials.get("ebTimezone") || "Asia/Shanghai"),
    sourceAccountId: sourceId,
    sourceAmount: cents,
    comment: buildComment(bill)
  };
  if (mapping.txType === 4) {
    body.destinationAccountId = destinationId;
    body.destinationAmount = cents;
  }
  if (push.dryRun) {
    push.usedSeconds.add(timeSec);
  }
  return { ok: true, body, timeSec };
}
async function pushBill(bill, push, override = {}) {
  const prepared = await buildTransaction(bill, push, override);
  if (!prepared.ok || prepared.skipped) {
    return {
      ok: prepared.ok,
      skipped: prepared.skipped,
      reason: prepared.reason
    };
  }
  const timeSec = prepared.timeSec ?? toSeconds(bill.time);
  if (push.dryRun) {
    return { ok: true, timeSec, transactionId: "dry-run" };
  }
  try {
    const transactionId = await push.client.addTransaction(prepared.body);
    push.usedSeconds.add(timeSec);
    return { ok: true, transactionId, timeSec };
  } catch (error) {
    return { ok: false, reason: describe(error) };
  }
}
async function modifyBill(bill, push, transactionId, override = {}) {
  if (!transactionId) {
    return { ok: false, reason: "\u7F3A\u5C11\u76EE\u6807\u7AEF\u4EA4\u6613 id\uFF0C\u8BF7\u5148\u6267\u884C\u4E00\u6B21\u6838\u5BF9" };
  }
  const prepared = await buildTransaction(bill, push, override, false);
  if (!prepared.ok || prepared.skipped) {
    return {
      ok: prepared.ok,
      skipped: prepared.skipped,
      reason: prepared.reason
    };
  }
  const body = { ...prepared.body, id: transactionId };
  try {
    await push.client.modifyTransaction(body);
    return { ok: true, transactionId, timeSec: prepared.timeSec };
  } catch (error) {
    return { ok: false, reason: describe(error) };
  }
}
async function buildPushContext(client, defaults, state, dryRun) {
  const accounts = await client.accounts();
  const categories = await client.categories();
  const used = new Set(Object.values(state.bills).map((item) => item.timeSec));
  for (const item of state.pending) used.add(toSeconds(item.bill.time));
  return {
    client,
    defaults,
    accounts: new AccountIndex(accounts),
    categories: new CategoryIndex(client, categories),
    usedSeconds: used,
    dryRun,
    state
  };
}

// ezbookkeeping/eb-reconcile.ts
var RECONCILE_PAGES = 100;
var RECENT_RECONCILE_PAGES = 1;
async function absorb(client, state, pages) {
  const added = [];
  let page = 0;
  while (page < pages) {
    const { items, hasMore } = await client.recentTransactions(page, 50);
    for (const item of items) {
      const billId = parseBillMarker(item.comment);
      if (billId === null) continue;
      const key = String(billId);
      if (state.bills[key]) continue;
      state.bills[key] = {
        revision: "",
        transactionId: item.id,
        timeSec: toSeconds(item.time)
      };
      added.push(billId);
    }
    if (!hasMore) break;
    page++;
  }
  if (added.length > 0) {
    try {
      const latest = findLatestBills(new Set(added));
      for (const billId of added) {
        const bill = latest.get(billId);
        if (bill) state.bills[String(billId)].revision = bill.revision;
      }
    } catch (error) {
      logLine(state, "w", `\u8865\u56DE\u6620\u5C04\u540E\u8BFB\u53D6\u6570\u636E\u96C6\u5931\u8D25\uFF1A${describe(error)}`);
    }
  }
  return added;
}
async function reconcile(client, state) {
  const added = await absorb(client, state, RECONCILE_PAGES);
  state.reconciledAt = Date.now();
  saveState(state);
  return added.length;
}
async function reconcileRecent(client, state) {
  const added = await absorb(client, state, RECENT_RECONCILE_PAGES);
  if (added.length > 0) saveState(state);
  return added.length;
}

// ezbookkeeping/eb-accounts.ts
function compareName(a, b) {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}
function planAccounts() {
  const mirror = readAccountMirror();
  const bills = collectAccountNames();
  if (!mirror) {
    return {
      plans: bills.names.map((name) => ({ name })),
      scanned: bills.scanned,
      truncated: bills.truncated,
      mirrorAvailable: false,
      mirrored: 0
    };
  }
  const plans = /* @__PURE__ */ new Map();
  for (const account of mirror.accounts) {
    plans.set(account.name, {
      name: account.name,
      kind: account.kind,
      currency: account.currency
    });
  }
  for (const name of bills.names) {
    if (!plans.has(name)) plans.set(name, { name });
  }
  return {
    plans: [...plans.values()].sort(compareName),
    scanned: bills.scanned,
    truncated: bills.truncated,
    mirrorAvailable: true,
    mirrored: mirror.accounts.length
  };
}
async function syncAccounts(client, state) {
  const plan = planAccounts();
  const accounts = await client.accounts();
  const byName = /* @__PURE__ */ new Map();
  let duplicateRows = 0;
  for (const account of accounts) {
    if (byName.has(account.name)) {
      duplicateRows++;
      continue;
    }
    byName.set(account.name, account.id);
  }
  const created = [];
  const failed = [];
  let existed = 0;
  for (const item of plan.plans) {
    if (byName.has(item.name)) {
      existed++;
      continue;
    }
    try {
      const id = await client.createAccount(item.name, {
        category: accountCategoryOfKind(item.name, item.kind),
        currency: item.currency
      });
      byName.set(item.name, id);
      created.push(item.name);
    } catch (error) {
      failed.push({ name: item.name, reason: describe(error) });
    }
  }
  state.accountNames = Object.fromEntries(byName);
  state.scannedAt = Date.now();
  saveState(state);
  return {
    created,
    existed,
    merged: duplicateRows,
    failed,
    scanned: plan.scanned,
    truncated: plan.truncated,
    mirrored: plan.mirrored,
    mirrorAvailable: plan.mirrorAvailable
  };
}

// ezbookkeeping/eb-sync.ts
var MAX_PUSH_PER_RUN = 100;
var MAX_PAGES = 10;
var DEFAULT_BATCH_BUDGET_MS = 8e3;
async function pushBatch(push, startSeq, options = {}) {
  const state = push.state;
  const budgetMs = options.budgetMs ?? DEFAULT_BATCH_BUDGET_MS;
  const maxPush = options.maxPush ?? MAX_PUSH_PER_RUN;
  const maxPages = options.maxPages ?? MAX_PAGES;
  const started = Date.now();
  const outcome = {
    cursor: startSeq,
    pushed: 0,
    skipped: 0,
    changed: 0,
    failed: 0,
    hasGap: false,
    pendingFull: false,
    done: false
  };
  let afterSeq = startSeq;
  let pages = 0;
  pagesLoop: while (outcome.pushed < maxPush && pages < maxPages) {
    if (Date.now() - started >= budgetMs) break;
    pages++;
    const page = queryPage(afterSeq);
    if (page.lastSeq > 0) state.datasetSeq = page.lastSeq;
    if (page.hasGap && !outcome.hasGap) {
      outcome.hasGap = true;
      logLine(state, "w", "\u6570\u636E\u96C6\u51FA\u73B0\u7F3A\u53E3\uFF08\u90E8\u5206\u8BB0\u5F55\u5DF2\u88AB\u6DD8\u6C70\uFF09\uFF0C\u5DF2\u4ECE\u6700\u65E9\u53EF\u7528\u8BB0\u5F55\u7EE7\u7EED");
      if (!push.dryRun) await reconcile(push.client, state);
      if (page.earliestSeq == null && page.records.length === 0 && !page.hasMore) {
        afterSeq = Math.max(afterSeq, page.lastSeq);
        state.consumedSeq = afterSeq;
        outcome.done = true;
        break;
      }
      if (page.earliestSeq != null) {
        afterSeq = Math.max(afterSeq, page.earliestSeq - 1);
        state.consumedSeq = afterSeq;
      }
    }
    for (const record of page.records) {
      if (outcome.pushed >= maxPush || Date.now() - started >= budgetMs) break pagesLoop;
      if (state.pending.length >= MAX_PENDING) {
        outcome.pendingFull = true;
        outcome.done = true;
        break;
      }
      const bill = record.data;
      if (!bill || typeof bill.billId !== "number") {
        outcome.skipped++;
        afterSeq = record.seq;
        state.consumedSeq = record.seq;
        continue;
      }
      const existing = state.bills[String(bill.billId)];
      if (existing) {
        if (existing.revision !== bill.revision) {
          outcome.changed++;
          if (!push.dryRun) {
            noteChanged(state, bill.billId, bill.revision);
            existing.revision = bill.revision;
          }
        } else {
          outcome.skipped++;
        }
        afterSeq = record.seq;
        state.consumedSeq = record.seq;
        continue;
      }
      const result = await pushBill(bill, push);
      state.consumedSeq = record.seq;
      afterSeq = record.seq;
      if (result.ok) {
        if (result.skipped) {
          outcome.skipped++;
          if (!push.dryRun) {
            addSkipped(state, bill.billId, "same-account", result.reason ?? "\u65E0\u9700\u63A8\u9001");
            saveState(state);
          }
          logLine(state, "i", `\u8D26\u5355 ${bill.billId} \u5DF2\u8DF3\u8FC7\uFF1A${result.reason ?? "\u65E0\u9700\u63A8\u9001"}`);
          continue;
        }
        outcome.pushed++;
        if (!push.dryRun) {
          state.bills[String(bill.billId)] = {
            revision: bill.revision,
            transactionId: result.transactionId ?? "",
            timeSec: result.timeSec ?? toSeconds(bill.time)
          };
          pruneBills(state);
          if (outcome.pushed % 10 === 0) saveState(state);
        }
        continue;
      }
      outcome.failed++;
      noteUnresolved(state, result.reason ?? "");
      logLine(state, "e", `\u8D26\u5355 ${bill.billId} \u63A8\u9001\u5931\u8D25\uFF1A${result.reason ?? "\u672A\u77E5\u9519\u8BEF"}`);
      if (!push.dryRun) {
        const item = {
          seq: record.seq,
          revision: bill.revision,
          bill,
          reason: result.reason ?? "\u672A\u77E5\u9519\u8BEF",
          attempts: 1
        };
        if (item.attempts >= MAX_PENDING_ATTEMPTS) {
          addSkipped(state, bill.billId, "retry-exhausted", item.reason);
        } else {
          state.pending.push(item);
        }
        saveState(state);
      }
    }
    if (outcome.done) break;
    if (!page.hasMore) {
      outcome.done = true;
      break;
    }
    afterSeq = Math.max(afterSeq, page.nextSeq);
  }
  outcome.cursor = afterSeq;
  if (!push.dryRun) saveState(state);
  return outcome;
}
async function retryPending(push, counters) {
  const state = push.state;
  if (state.pending.length === 0) return;
  let latest = /* @__PURE__ */ new Map();
  try {
    latest = findLatestBills(new Set(state.pending.map((item) => item.bill.billId)));
  } catch (error) {
    logLine(state, "w", `\u91CD\u8BD5\u524D\u8BFB\u53D6\u6570\u636E\u96C6\u5931\u8D25\uFF0C\u6CBF\u7528\u5F85\u4FEE\u590D\u5FEB\u7167\uFF1A${describe(error)}`);
  }
  const kept = [];
  for (const item of state.pending) {
    if (counters.pushed >= MAX_PUSH_PER_RUN) {
      kept.push(item);
      continue;
    }
    if (state.bills[String(item.bill.billId)]) {
      counters.skipped++;
      continue;
    }
    const bill = latest.get(item.bill.billId);
    if (!bill) {
      item.reason = "\u4E0A\u6E38\u5DF2\u65E0\u6B64\u8D26\u5355";
      kept.push(item);
      continue;
    }
    item.bill = bill;
    item.revision = bill.revision;
    const result = await pushBill(bill, push);
    if (result.ok) {
      if (result.skipped) {
        counters.skipped++;
        if (!push.dryRun) {
          addSkipped(state, bill.billId, "same-account", result.reason ?? "\u65E0\u9700\u63A8\u9001");
        }
        logLine(state, "i", `\u8D26\u5355 ${bill.billId} \u5DF2\u8DF3\u8FC7\uFF1A${result.reason ?? "\u65E0\u9700\u63A8\u9001"}`);
        continue;
      }
      if (!push.dryRun) {
        state.bills[String(bill.billId)] = {
          revision: bill.revision,
          transactionId: result.transactionId ?? "",
          timeSec: result.timeSec ?? toSeconds(bill.time)
        };
      }
      counters.pushed++;
      if (!push.dryRun && counters.pushed % 10 === 0) saveState(state);
      continue;
    }
    counters.failed++;
    noteUnresolved(state, result.reason ?? "");
    keepOrExhaust(state, item, result.reason ?? "\u672A\u77E5\u9519\u8BEF", kept);
    logLine(state, "e", `\u8D26\u5355 ${bill.billId} \u91CD\u8BD5\u5931\u8D25\uFF1A${result.reason ?? "\u672A\u77E5\u9519\u8BEF"}`);
  }
  state.pending = kept;
}
async function runSync(cfg, defaults, dryRun) {
  const client = createClient(cfg);
  const state = loadState();
  const push = await buildPushContext(client, defaults, state, dryRun);
  const counters = { pushed: 0, skipped: 0, failed: 0 };
  let changed = 0;
  let hasGap = false;
  if (!dryRun) {
    if (state.reconciledAt === 0) {
      const added = await reconcile(client, state);
      if (added > 0) logLine(state, "i", `\u4ECE ezBookkeeping \u91CD\u5EFA\u4E86 ${added} \u6761\u5DF2\u540C\u6B65\u6620\u5C04`);
    } else {
      const recovered = await reconcileRecent(client, state);
      if (recovered > 0) logLine(state, "i", `\u8865\u56DE ${recovered} \u6761\u5DF2\u63A8\u9001\u4F46\u672A\u843D\u76D8\u7684\u8D26\u5355`);
    }
  }
  state.unresolved = { accounts: [], categories: [] };
  await retryPending(push, counters);
  const batch = await pushBatch(push, state.consumedSeq, {
    maxPush: MAX_PUSH_PER_RUN - counters.pushed
  });
  counters.pushed += batch.pushed;
  counters.skipped += batch.skipped;
  counters.failed += batch.failed;
  changed += batch.changed;
  hasGap = hasGap || batch.hasGap;
  const pendingFull = batch.pendingFull;
  if (state.pending.length > MAX_PENDING) {
    state.pending = state.pending.slice(0, MAX_PENDING);
  }
  const failed = counters.failed;
  const message = failed > 0 ? `${failed} \u7B14\u5F85\u91CD\u8BD5` : "OK";
  const remaining = Math.max(0, state.datasetSeq - state.consumedSeq);
  state.lastRun = {
    at: Date.now(),
    pushed: counters.pushed,
    skipped: counters.skipped,
    changed,
    failed,
    message
  };
  logLine(
    state,
    "i",
    `\u540C\u6B65\u5B8C\u6210\uFF1A\u63A8\u9001 ${counters.pushed}\uFF0C\u8DF3\u8FC7 ${counters.skipped}\uFF0C\u53D8\u66F4 ${changed}\uFF0C\u5931\u8D25 ${failed}`
  );
  if (!dryRun) saveState(state);
  return {
    pushed: counters.pushed,
    skipped: counters.skipped,
    changed,
    failed,
    pending: state.pending.length,
    remaining,
    dryRun,
    message,
    hasGap,
    pendingFull
  };
}
async function runSyncTaskStep(cfg, defaults, cursorText, budgetMs) {
  const client = createClient(cfg);
  const state = loadState();
  const push = await buildPushContext(client, defaults, state, false);
  const first = !cursorText || cursorText === "0";
  if (first) {
    if (state.reconciledAt === 0) {
      await reconcile(client, state);
    } else {
      const recovered = await reconcileRecent(client, state);
      if (recovered > 0) logLine(state, "i", `\u8865\u56DE ${recovered} \u6761\u5DF2\u63A8\u9001\u4F46\u672A\u843D\u76D8\u7684\u8D26\u5355`);
    }
    state.unresolved = { accounts: [], categories: [] };
    await retryPending(push, { pushed: 0, skipped: 0, failed: 0 });
  }
  const batch = await pushBatch(push, state.consumedSeq, {
    budgetMs: budgetMs > 0 ? budgetMs : DEFAULT_BATCH_BUDGET_MS,
    maxPush: 50
  });
  const total = state.datasetSeq;
  const reachedEnd = total > 0 && state.consumedSeq >= total;
  const finished = batch.done || reachedEnd || batch.pendingFull;
  let message = `\u5DF2\u540C\u6B65 ${state.consumedSeq} / ${total || "?"} \u6761`;
  if (batch.pendingFull) {
    message += `\uFF1B\u5F85\u4FEE\u590D\u5DF2\u8FBE ${state.pending.length} \u6761\uFF0C\u5148\u5904\u7406\u540E\u518D\u7EE7\u7EED`;
  } else if (!finished) {
    message += `\uFF1B\u672C\u6279\u63A8\u9001 ${batch.pushed} \u6761`;
  }
  if (batch.failed > 0) {
    message += `\uFF1B${batch.failed} \u7B14\u5F85\u4FEE\u590D`;
  }
  return {
    cursor: batch.cursor,
    done: state.consumedSeq,
    total,
    finished,
    message
  };
}

// ezbookkeeping/eb-repair.ts
var DRAFT_FILE = "repair-draft.json";
function loadDraft() {
  try {
    const raw = ctx.files.read(DRAFT_FILE);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (typeof parsed.billId !== "number") return null;
    return parsed;
  } catch {
    return null;
  }
}
function saveDraft(draft) {
  ctx.files.write(DRAFT_FILE, JSON.stringify(draft));
}
function clearDraft() {
  ctx.files.write(DRAFT_FILE, "");
}
function validateDraft(bill, draft, mode) {
  const mapping = mapBillType(bill.type);
  if (mapping.txType === 4) {
    const touched = Boolean(draft.sourceAccountId || draft.destinationAccountId);
    if (!touched && mode === "modify") return null;
    if (!draft.sourceAccountId || !draft.destinationAccountId) {
      return "\u8F6C\u8D26\u5FC5\u987B\u540C\u65F6\u9009\u62E9\u8F6C\u51FA\u4E0E\u8F6C\u5165\u8D26\u6237";
    }
    if (draft.sourceAccountId === draft.destinationAccountId) {
      return "\u8F6C\u51FA\u4E0E\u8F6C\u5165\u8D26\u6237\u4E0D\u80FD\u76F8\u540C";
    }
    return null;
  }
  if (mode === "repair" && !draft.sourceAccountId) {
    return "\u8BF7\u9009\u62E9\u8D26\u6237";
  }
  return null;
}
async function applyRepair(client, defaults, state, draft) {
  const item = findPending(state, draft.billId);
  if (!item) return { ok: false, reason: "\u8BE5\u8D26\u5355\u5DF2\u4E0D\u5728\u5F85\u4FEE\u590D\u5217\u8868" };
  if (state.bills[String(draft.billId)]) {
    state.pending = state.pending.filter((row) => row.bill.billId !== draft.billId);
    saveState(state);
    return { ok: true, skipped: true, reason: "\u76EE\u6807\u7AEF\u5DF2\u5B58\u5728\u8BE5\u8D26\u5355" };
  }
  const invalid = validateDraft(item.bill, draft, "repair");
  if (invalid) return { ok: false, reason: invalid };
  const push = await buildPushContext(client, defaults, state, false);
  const result = await pushBill(item.bill, push, draft);
  if (!result.ok) {
    item.attempts += 1;
    item.reason = result.reason ?? "\u672A\u77E5\u9519\u8BEF";
    if (item.attempts >= MAX_PENDING_ATTEMPTS) {
      state.pending = state.pending.filter((row) => row.bill.billId !== draft.billId);
      addSkipped(state, draft.billId, "retry-exhausted", item.reason);
    }
    saveState(state);
    return { ok: false, reason: item.reason };
  }
  if (result.skipped) {
    state.pending = state.pending.filter((row) => row.bill.billId !== draft.billId);
    addSkipped(state, draft.billId, "same-account", result.reason ?? "\u65E0\u9700\u63A8\u9001");
    saveState(state);
    return { ok: true, skipped: true, reason: result.reason };
  }
  state.bills[String(draft.billId)] = {
    revision: item.bill.revision,
    transactionId: result.transactionId ?? "",
    timeSec: result.timeSec ?? toSeconds(item.bill.time)
  };
  state.pending = state.pending.filter((row) => row.bill.billId !== draft.billId);
  saveState(state);
  return { ok: true };
}
async function applyModify(client, defaults, state, draft) {
  const key = String(draft.billId);
  const entry = state.changed[key];
  const mapped = state.bills[key];
  if (!entry || !mapped) return { ok: false, reason: "\u8BE5\u8D26\u5355\u5DF2\u4E0D\u5728\u300C\u4E0A\u6E38\u5DF2\u53D8\u300D\u5217\u8868" };
  if (!mapped.transactionId) {
    return { ok: false, reason: "\u7F3A\u5C11\u76EE\u6807\u7AEF\u4EA4\u6613 id\uFF0C\u8BF7\u5148\u6267\u884C\u4E00\u6B21\u300C\u91CD\u5EFA\u672C\u5730\u6E38\u6807\u300D\u6838\u5BF9" };
  }
  const bill = findLatestBill(draft.billId);
  if (!bill) return { ok: false, reason: "\u4E0A\u6E38\u5DF2\u65E0\u6B64\u8D26\u5355" };
  const invalid = validateDraft(bill, draft, "modify");
  if (invalid) return { ok: false, reason: invalid };
  const push = await buildPushContext(client, defaults, state, false);
  const result = await modifyBill(bill, push, mapped.transactionId, draft);
  if (!result.ok || result.skipped) {
    return { ok: false, skipped: result.skipped, reason: result.reason ?? "\u4FEE\u6539\u5931\u8D25" };
  }
  state.bills[key] = {
    revision: bill.revision,
    transactionId: mapped.transactionId,
    timeSec: result.timeSec ?? toSeconds(bill.time)
  };
  removeChanged(state, draft.billId);
  saveState(state);
  return { ok: true };
}
function restoreSkipped(state, billId) {
  const removed = removeSkipped(state, billId);
  if (!removed) return { ok: false, reason: "\u8BE5\u8D26\u5355\u5DF2\u4E0D\u5728\u5DF2\u8DF3\u8FC7\u5217\u8868" };
  if (state.bills[String(billId)]) {
    saveState(state);
    return { ok: false, reason: "\u76EE\u6807\u7AEF\u5DF2\u5B58\u5728\u8BE5\u8D26\u5355\uFF0C\u65E0\u9700\u91CD\u63A8" };
  }
  if (findPending(state, billId)) {
    saveState(state);
    return { ok: true };
  }
  const bill = findLatestBill(billId);
  if (!bill) {
    addSkipped(state, billId, "upstream-missing", "\u4E0A\u6E38\u5DF2\u65E0\u6B64\u8D26\u5355");
    saveState(state);
    return { ok: false, reason: "\u4E0A\u6E38\u5DF2\u65E0\u6B64\u8D26\u5355" };
  }
  state.pending.push({
    seq: 0,
    revision: bill.revision,
    bill,
    reason: removed.reason,
    attempts: 0
  });
  saveState(state);
  return { ok: true, bill };
}
function clearManualIgnores(state) {
  const before = state.skipped.length;
  state.skipped = state.skipped.filter((item) => item.kind !== "manual-ignore");
  const removed = before - state.skipped.length;
  if (removed > 0) saveState(state);
  return removed;
}

// ezbookkeeping/ui.ts
function formatTime(ms) {
  if (!ms) return "\u2014";
  const d = new Date(ms);
  const pad = (v) => v < 10 ? `0${v}` : String(v);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(
    d.getMinutes()
  )}`;
}
function buildDetail(status) {
  const run = status.lastRun;
  const children = [];
  if (status.toast) {
    children.push({ type: "text", body: status.toast, tone: "warn", card: false });
  }
  children.push({
    type: "statusCard",
    label: "ezBookkeeping",
    value: status.configured ? "\u5DF2\u914D\u7F6E" : "\u672A\u914D\u7F6E",
    tone: status.configured ? "ok" : "warn",
    detail: status.configured ? status.baseUrl : "\u8BF7\u5728\u4E0B\u65B9\u70B9\u300C\u914D\u7F6E\u8FDE\u63A5\u300D\uFF0C\u586B\u5199\u5730\u5740\u4E0E\u8D26\u53F7\u5BC6\u7801\uFF08\u4E5F\u53EF\u7528 API Token\uFF09"
  });
  if (!status.configured) {
    children.push({
      type: "text",
      body: "\u8BF7\u70B9\u9875\u9762\u9876\u90E8\u7684\u300C\u767B\u5F55\u300D\u586B\u5199 ezBookkeeping \u5730\u5740\u4E0E\u8D26\u53F7\u5BC6\u7801\uFF1BToken \u8FC7\u671F\u4F1A\u81EA\u52A8\u7EED\u767B\uFF0C\u7559\u7A7A Token \u5373\u53EF\u3002",
      tone: "neutral",
      card: false
    });
  }
  const remaining = Math.max(0, status.datasetSeq - status.consumedSeq);
  const syncChildren = [
    {
      type: "keyValue",
      entries: [
        {
          key: "\u8FDE\u63A5",
          value: status.configured ? status.baseUrl : "\u672A\u914D\u7F6E",
          tone: status.configured ? "ok" : "warn"
        },
        {
          key: "\u540C\u6B65\u8FDB\u5EA6",
          value: status.datasetSeq > 0 ? `\u5DF2\u540C\u6B65 ${status.consumedSeq} / ${status.datasetSeq} \u6761\uFF0C\u5269\u4F59 ${remaining}` : "\u5C1A\u672A\u8BFB\u53D6\u6570\u636E\u96C6"
        },
        { key: "\u4E0A\u6B21\u540C\u6B65", value: run ? formatTime(run.at) : "\u5C1A\u672A\u540C\u6B65" },
        { key: "\u63A8\u9001 / \u8DF3\u8FC7 / \u53D8\u66F4", value: run ? `${run.pushed} / ${run.skipped} / ${run.changed}` : "\u2014" },
        {
          key: "\u5931\u8D25",
          value: run ? String(run.failed) : "0",
          tone: run && run.failed > 0 ? "warn" : "neutral"
        },
        { key: "\u5F85\u4FEE\u590D", value: `${status.pending} \u7B14`, tone: status.pending > 0 ? "warn" : "neutral" },
        { key: "\u5DF2\u8DF3\u8FC7", value: `${status.skipped} \u7B14` },
        { key: "\u4E0A\u6E38\u5DF2\u53D8", value: `${status.changed} \u7B14`, tone: status.changed > 0 ? "warn" : "neutral" },
        {
          key: "\u8D26\u6237\u540C\u6B65",
          value: status.accountSync ? `\u5DF2\u626B\u63CF ${status.accountSync.accounts} \u4E2A\u8D26\u6237 \xB7 ${formatTime(status.accountSync.scannedAt)}` : "\u5C1A\u672A\u6267\u884C"
        }
      ]
    },
    // 进度环：一眼看出「已推多少 / 还剩多少」，避免误以为一直卡在同一批
    ...status.datasetSeq > 0 ? [
      {
        type: "chart",
        chart: {
          kind: "progressRing",
          fraction: Math.min(1, status.consumedSeq / status.datasetSeq),
          centerText: `${Math.round(
            Math.min(1, status.consumedSeq / status.datasetSeq) * 100
          )}%`,
          subtitle: `\u5DF2\u540C\u6B65 ${status.consumedSeq} / ${status.datasetSeq} \u6761\uFF0C\u5269\u4F59 ${remaining}`
        }
      }
    ] : [],
    {
      type: "row",
      children: [
        { type: "button", label: "\u7ACB\u5373\u540C\u6B65", actionId: "sync-now", primary: true },
        { type: "button", label: "\u6253\u5F00 ezBookkeeping", launch: "surface" }
      ]
    }
  ];
  if (!status.configured) {
    syncChildren.unshift({
      type: "text",
      card: false,
      tone: "warn",
      body: "\u5C1A\u672A\u914D\u7F6E\u5730\u5740\u4E0E\u8D26\u53F7\u5BC6\u7801\uFF1A\u8BF7\u56DE\u63D2\u4EF6\u8BE6\u60C5\u9875\u70B9\u300C\u767B\u5F55\u300D\uFF0C\u914D\u7F6E\u5B8C\u6210\u540E\u8FD9\u91CC\u4F1A\u81EA\u52A8\u6709\u6570\u636E\u3002"
    });
  }
  children.push({
    type: "column",
    card: true,
    title: "\u540C\u6B65\u72B6\u6001",
    widget: { id: "eb-sync-status", title: "\u540C\u6B65\u72B6\u6001", size: "large" },
    children: syncChildren
  });
  children.push({
    type: "row",
    children: [
      { type: "button", label: "\u9884\u89C8", actionId: "sync-dry-run" },
      { type: "button", label: "\u540C\u6B65\u8D26\u6237", actionId: "sync-accounts" }
    ]
  });
  const unresolved = [...status.unresolved.accounts, ...status.unresolved.categories];
  if (unresolved.length > 0) {
    children.push({
      type: "collapsible",
      title: "\u672A\u5339\u914D\u9879\uFF08\u8FD9\u4E9B\u8D26\u5355\u6682\u4E0D\u4F1A\u63A8\u9001\uFF09",
      summary: `${unresolved.length} \u9879`,
      collapsed: false,
      children: [
        {
          type: "text",
          card: false,
          body: unresolved.join("\n")
        }
      ]
    });
  }
  children.push({
    type: "button",
    label: "\u91CD\u5EFA\u672C\u5730\u6E38\u6807",
    actionId: "reset-cursor"
  });
  children.push({
    type: "text",
    body: "\u540C\u6B65\u53EA\u8BFB\u53D6\u81EA\u52A8\u8BB0\u8D26\u53D1\u5E03\u7684\u6570\u636E\u96C6\uFF08\u9700\u5728\u300C\u8BBE\u7F6E \u2192 \u6570\u636E\u5171\u4EAB\u300D\u6388\u6743\uFF09\u3002\u81EA\u52A8\u8BB0\u8D26\u6570\u636E\u6E90\u63D2\u4EF6\u53EA\u5728\u624B\u673A\u7AEF\u53D1\u5E03\uFF1B\u684C\u9762\u7AEF\u53EF\u4EE5\u914D\u7F6E\u3001\u6D4F\u89C8\u4E0E\u624B\u52A8\u8BB0\u8D26\u3002",
    tone: "neutral",
    card: false
  });
  if (status.logs.length > 0) {
    children.push({
      type: "collapsible",
      title: "\u6700\u8FD1\u65E5\u5FD7",
      collapsed: true,
      summary: `${status.logs.length} \u6761`,
      children: [
        {
          type: "text",
          card: false,
          body: status.logs.map((line) => `${formatTime(line.at)} [${line.level}] ${line.text}`).join("\n")
        }
      ]
    });
  }
  return { type: "column", children };
}
var CATEGORY_AUTO = "__auto__";
function moneyText(bill) {
  return `\xA5${Number(bill.money ?? 0).toFixed(2)}`;
}
function billSummary(bill, reason) {
  const name = bill.shopName || bill.shopItem || "\uFF08\u65E0\u5546\u6237\uFF09";
  const tail = reason ? ` \xB7 ${reason}` : "";
  return `#${bill.billId} ${moneyText(bill)} ${name}${tail}`;
}
function buildRoot(status, state) {
  const detail = buildDetail(status);
  const plugin = detail.type === "column" ? { ...detail, title: "\u63D2\u4EF6" } : detail;
  const tabs = [plugin];
  const changed = Object.keys(state.changed ?? {}).length;
  if (state.pending.length > 0 || state.skipped.length > 0 || changed > 0) {
    tabs.push(buildIssueTab(state));
  }
  return { type: "tabs", children: tabs };
}
function issueList(items, actionId, emptyHint) {
  const shown = items.slice(0, 50);
  return {
    type: "list",
    emptyHint,
    items: shown.map((item) => [{ type: "text", card: false, body: item.text }]),
    itemActionId: actionId,
    itemPayloads: shown.map((item) => String(item.billId))
  };
}
function buildIssueTab(state) {
  const pendingItems = state.pending.map((item) => ({
    billId: item.bill.billId,
    text: billSummary(item.bill, item.reason)
  }));
  const skippedItems = state.skipped.map((item) => ({
    billId: item.billId,
    text: `#${item.billId} \xB7 ${item.reason}`
  }));
  const changedItems = Object.entries(state.changed ?? {}).map(([billId, entry]) => ({
    billId: Number(billId),
    text: `#${billId} \xB7 \u4E0A\u6E38\u5DF2\u66F4\u65B0\uFF08${entry.revision.slice(0, 8)}\uFF09`
  }));
  const children = [
    {
      type: "text",
      title: "\u95EE\u9898\u8D26\u5355",
      body: `\u5F85\u4FEE\u590D ${pendingItems.length} \u6761\uFF0C\u5DF2\u8DF3\u8FC7 ${skippedItems.length} \u6761\uFF0C\u4E0A\u6E38\u5DF2\u53D8 ${changedItems.length} \u6761\u3002\u5F85\u4FEE\u590D\u53EF\u9010\u6761\u6307\u5B9A\u8D26\u6237/\u5206\u7C7B\u540E\u91CD\u63A8\uFF1B\u4E0A\u6E38\u5DF2\u53D8\u4F1A\u628A\u6700\u65B0\u5185\u5BB9\u6539\u5230\u76EE\u6807\u7AEF\u3002`,
      card: true
    }
  ];
  children.push({
    type: "collapsible",
    title: `\u5F85\u4FEE\u590D\uFF08${pendingItems.length}\uFF09`,
    summary: pendingItems.length ? "\u70B9\u51FB\u4E00\u6761\u5F00\u59CB\u4FEE\u590D" : "\u6CA1\u6709\u5F85\u4FEE\u590D\u8D26\u5355",
    collapsed: pendingItems.length === 0,
    children: [
      issueList(pendingItems, "repair-open", "\u6CA1\u6709\u5F85\u4FEE\u590D\u8D26\u5355"),
      {
        type: "row",
        children: [
          { type: "button", label: "\u5168\u90E8\u91CD\u8BD5", actionId: "retry-all", primary: true },
          { type: "button", label: "\u6E05\u7406\u5DF2\u5FFD\u7565", actionId: "clear-skipped" }
        ]
      }
    ]
  });
  children.push({
    type: "collapsible",
    title: `\u5DF2\u8DF3\u8FC7\uFF08${skippedItems.length}\uFF09`,
    summary: skippedItems.length ? "\u89C4\u5219\u6027\u8DF3\u8FC7\uFF0C\u53EF\u91CD\u65B0\u5C1D\u8BD5" : "\u6CA1\u6709\u5DF2\u8DF3\u8FC7\u8D26\u5355",
    collapsed: skippedItems.length === 0,
    children: [issueList(skippedItems, "skip-open", "\u6CA1\u6709\u5DF2\u8DF3\u8FC7\u8D26\u5355")]
  });
  children.push({
    type: "collapsible",
    title: `\u4E0A\u6E38\u5DF2\u53D8\uFF08${changedItems.length}\uFF09`,
    summary: changedItems.length ? "\u70B9\u51FB\u4E00\u6761\u628A\u6700\u65B0\u5185\u5BB9\u6539\u5230\u76EE\u6807\u7AEF" : "\u6CA1\u6709\u5F85\u66F4\u65B0\u7684\u5DF2\u540C\u6B65\u8D26\u5355",
    collapsed: changedItems.length === 0,
    children: [issueList(changedItems, "change-open", "\u6CA1\u6709\u5F85\u66F4\u65B0\u7684\u5DF2\u540C\u6B65\u8D26\u5355")]
  });
  return { type: "column", title: "\u95EE\u9898\u8D26\u5355", children };
}
function categoryCandidates(categories, type) {
  const out = [];
  for (const top of categories) {
    if (top.type !== type) continue;
    for (const child of top.children) {
      out.push({
        id: child.id,
        label: `${top.name} / ${child.name}`,
        detail: `#${child.id}`
      });
    }
  }
  return out;
}
function buildRepairEditor(args) {
  const { bill, reason, accounts, categories, draft } = args;
  const mode = args.mode ?? draft.mode ?? "repair";
  const mapping = mapBillType(bill.type);
  const isTransfer = mapping.txType === 4;
  const catType = isTransfer ? 3 : mapping.categoryType;
  const accountCandidates = accounts.map((account) => ({
    id: account.id,
    label: account.hidden ? `${account.name}\uFF08\u5DF2\u9690\u85CF\uFF09` : account.name,
    detail: `#${account.id}`,
    tone: account.hidden ? "warn" : void 0,
    disabled: account.hidden
  }));
  const categoryList = [
    { id: CATEGORY_AUTO, label: "\u81EA\u52A8\u5206\u7C7B\uFF08\u6309\u8D26\u5355\u5206\u7C7B\u540D\uFF09" },
    ...categoryCandidates(categories, catType)
  ];
  const original = splitCategory(bill.cateName);
  const categoryName = original.child ? `${original.parent} / ${original.child}` : original.parent || "\uFF08\u65E0\uFF09";
  const children = [
    {
      type: "row",
      children: [{ type: "button", label: "\u8FD4\u56DE\u95EE\u9898\u8D26\u5355", actionId: "repair-cancel" }]
    },
    ...args.notice ? [{ type: "text", body: args.notice, tone: "error", card: false }] : [],
    {
      type: "text",
      title: mode === "modify" ? `\u66F4\u65B0\u5DF2\u540C\u6B65\u8D26\u5355 #${bill.billId}` : `\u4FEE\u590D\u8D26\u5355 #${bill.billId}`,
      body: mode === "modify" ? "\u4FDD\u5B58\u540E\u4F1A\u628A\u6570\u636E\u96C6\u91CC\u7684\u6700\u65B0\u5185\u5BB9\u6539\u5230\u76EE\u6807\u7AEF\uFF1B\u8D26\u6237/\u5206\u7C7B\u7559\u7A7A\u8868\u793A\u6CBF\u7528\u81EA\u52A8\u5339\u914D\u3002" : "\u4FDD\u5B58\u540E\u53EA\u91CD\u63A8\u8FD9\u4E00\u6761\uFF1B\u5931\u8D25\u539F\u56E0\u4F1A\u66F4\u65B0\uFF0C\u53EF\u518D\u6B21\u7F16\u8F91\u3002",
      card: true
    },
    {
      type: "keyValue",
      entries: [
        { key: "\u65F6\u95F4", value: formatTime(bill.time) },
        { key: "\u91D1\u989D", value: moneyText(bill) },
        { key: "\u5546\u6237", value: bill.shopName || bill.shopItem || "\uFF08\u65E0\uFF09" },
        { key: "\u539F\u8D26\u6237", value: sourceAccountName(bill) || "\uFF08\u65E0\uFF09" },
        ...isTransfer ? [{ key: "\u539F\u8F6C\u5165\u8D26\u6237", value: destinationAccountName(bill) || "\uFF08\u65E0\uFF09" }] : [],
        { key: "\u539F\u5206\u7C7B", value: categoryName },
        {
          key: mode === "modify" ? "\u53D8\u66F4" : "\u5931\u8D25\u539F\u56E0",
          value: reason || "\u672A\u77E5\u9519\u8BEF",
          tone: mode === "modify" ? "neutral" : "warn"
        }
      ]
    },
    {
      type: "picker",
      actionId: "repair-account",
      title: isTransfer ? "\u8F6C\u51FA\u8D26\u6237" : "\u8D26\u6237",
      candidates: accountCandidates,
      selectedIds: draft.sourceAccountId ? [draft.sourceAccountId] : [],
      emptyHint: "\u76EE\u6807\u7AEF\u8FD8\u6CA1\u6709\u8D26\u6237\uFF0C\u8BF7\u5148\u6267\u884C\u300C\u540C\u6B65\u8D26\u6237\u300D"
    },
    ...isTransfer ? [
      {
        type: "picker",
        actionId: "repair-destination",
        title: "\u8F6C\u5165\u8D26\u6237",
        candidates: accountCandidates,
        selectedIds: draft.destinationAccountId ? [draft.destinationAccountId] : [],
        emptyHint: "\u76EE\u6807\u7AEF\u8FD8\u6CA1\u6709\u8D26\u6237\uFF0C\u8BF7\u5148\u6267\u884C\u300C\u540C\u6B65\u8D26\u6237\u300D"
      }
    ] : [],
    {
      type: "picker",
      actionId: "repair-category",
      title: "\u5206\u7C7B",
      candidates: categoryList,
      selectedIds: [draft.categoryId ?? CATEGORY_AUTO],
      emptyHint: "\u8BE5\u7C7B\u578B\u4E0B\u6CA1\u6709\u4E8C\u7EA7\u5206\u7C7B\uFF0C\u53EF\u5148\u4FDD\u7559\u300C\u81EA\u52A8\u5206\u7C7B\u300D"
    },
    {
      type: "row",
      children: [
        {
          type: "button",
          label: mode === "modify" ? "\u4FDD\u5B58\u5E76\u66F4\u65B0" : "\u4FDD\u5B58\u5E76\u91CD\u63A8",
          actionId: mode === "modify" ? "change-save" : "repair-save",
          primary: true
        },
        { type: "button", label: "\u53D6\u6D88", actionId: "repair-cancel" },
        {
          type: "button",
          label: mode === "modify" ? "\u5FFD\u7565\u53D8\u66F4" : "\u5FFD\u7565\u6B64\u5355",
          actionId: mode === "modify" ? "change-ignore" : "repair-ignore"
        }
      ]
    }
  ];
  return { type: "column", children };
}
function buildSkippedView(item) {
  return {
    type: "column",
    children: [
      {
        type: "text",
        title: `\u5DF2\u8DF3\u8FC7\u8D26\u5355 #${item.billId}`,
        body: item.reason,
        card: true
      },
      {
        type: "row",
        children: [
          {
            type: "button",
            label: "\u91CD\u65B0\u5C1D\u8BD5",
            actionId: "skip-retry",
            payload: String(item.billId),
            primary: true
          },
          {
            type: "button",
            label: "\u79FB\u51FA\u5217\u8868",
            actionId: "skip-drop",
            payload: String(item.billId)
          },
          { type: "button", label: "\u8FD4\u56DE\u95EE\u9898\u8D26\u5355", actionId: "repair-cancel" }
        ]
      }
    ]
  };
}
function buildHeader(status) {
  const run = status.lastRun;
  return [
    {
      id: "eb-sync",
      title: "ezBookkeeping \u540C\u6B65",
      icon: "wallet",
      value: run ? `\u5DF2\u540C\u6B65 ${run.pushed}` : "\u672A\u540C\u6B65",
      caption: status.pending > 0 ? `\u5F85\u91CD\u8BD5 ${status.pending} \u7B14` : "\u70B9\u51FB\u7ACB\u5373\u540C\u6B65",
      tone: status.pending > 0 ? "WARNING" : "DEFAULT",
      actionId: "sync-now"
    }
  ];
}

// ezbookkeeping/eb-actions.ts
function needConfig(deps) {
  if (deps.configured) return null;
  return { type: "showMessage", text: "\u8BF7\u5148\u70B9\u300C\u767B\u5F55\u300D\u914D\u7F6E\u5730\u5740\u4E0E\u8D26\u53F7\u5BC6\u7801" };
}
function tryStartHostTask() {
  const task = ctx.task;
  if (!task || typeof task.run !== "function") return null;
  const state = loadState();
  try {
    return task.run({
      kind: "sync-bills",
      title: "\u540C\u6B65\u8D26\u5355",
      total: state.datasetSeq > state.consumedSeq ? state.datasetSeq : void 0,
      unit: "\u6761",
      budgetMs: 5e3
    });
  } catch {
    return null;
  }
}
async function openEditor(deps, billIdText, patch = {}, notice) {
  const billId = Number(billIdText);
  if (!Number.isFinite(billId) || billId <= 0) {
    return { type: "showMessage", text: "\u8D26\u5355\u6807\u8BC6\u65E0\u6548" };
  }
  const missing = needConfig(deps);
  if (missing) return missing;
  const state = loadState();
  const previous = loadDraft();
  const mode = patch.mode ?? (previous && previous.billId === billId ? previous.mode : void 0) ?? (findPending(state, billId) ? "repair" : "modify");
  let bill;
  let reason;
  if (mode === "repair") {
    const item = findPending(state, billId);
    if (!item) return { type: "showMessage", text: "\u8BE5\u8D26\u5355\u5DF2\u4E0D\u5728\u5F85\u4FEE\u590D\u5217\u8868" };
    bill = item.bill;
    reason = item.reason;
  } else {
    if (!state.changed[String(billId)]) {
      return { type: "showMessage", text: "\u8BE5\u8D26\u5355\u5DF2\u4E0D\u5728\u300C\u4E0A\u6E38\u5DF2\u53D8\u300D\u5217\u8868" };
    }
    const latest = findLatestBill(billId);
    if (!latest) return { type: "showMessage", text: "\u4E0A\u6E38\u5DF2\u65E0\u6B64\u8D26\u5355" };
    bill = latest;
    reason = "\u4E0A\u6E38\u8D26\u5355\u5DF2\u66F4\u65B0";
  }
  try {
    const client = createClient(deps.readConfig());
    const accounts = await client.accounts();
    const categories = await client.categories();
    const base = previous && previous.billId === billId ? previous : { billId };
    const draft = { ...base, ...patch, billId, mode };
    saveDraft(draft);
    return {
      type: "refreshUi",
      root: buildRepairEditor({
        bill,
        reason,
        accounts,
        categories,
        draft,
        notice,
        mode
      })
    };
  } catch (error) {
    return { type: "showMessage", text: deps.describe(error) };
  }
}
async function handleAction(actionId, value, deps) {
  if (actionId === "sync-now") {
    const missing = needConfig(deps);
    if (missing) return missing;
    const started = tryStartHostTask();
    if (started) {
      return deps.refresh(`\u5DF2\u5728\u540E\u53F0\u5F00\u59CB\u540C\u6B65\uFF08\u4EFB\u52A1 #${started.id}\uFF09\uFF0C\u8FDB\u5EA6\u89C1\u53F3\u4E0B\u89D2\u4EFB\u52A1\u73AF`);
    }
    return deps.runSync(false);
  }
  if (actionId === "sync-dry-run") return deps.runSync(true);
  if (actionId === "retry-all") return deps.runSync(false);
  if (actionId === "reset-cursor") {
    resetState();
    return deps.refresh("\u672C\u5730\u6E38\u6807\u4E0E\u6620\u5C04\u5DF2\u6E05\u7A7A\uFF1B\u4E0B\u6B21\u540C\u6B65\u4F1A\u5148\u4ECE\u76EE\u6807\u7AEF\u6838\u5BF9\u518D\u63A8\u9001");
  }
  if (actionId === "sync-accounts") {
    const missing = needConfig(deps);
    if (missing) return missing;
    try {
      const state = loadState();
      const client = createClient(deps.readConfig());
      const result = await syncAccounts(client, state);
      const parts = [
        result.mirrorAvailable ? `\u8D26\u6237\u6E05\u5355 ${result.mirrored} \u4E2A` : "\u672A\u8BFB\u53D6\u5230\u8D26\u6237\u6E05\u5355\uFF08\u53EF\u5728\u300C\u6570\u636E\u5171\u4EAB\u300D\u6388\u6743\u540E\u8865\u9F50\uFF09",
        `\u626B\u63CF ${result.scanned} \u6761\u8D26\u5355`,
        `\u65B0\u5EFA ${result.created.length} \u4E2A\u8D26\u6237`,
        `\u5DF2\u5B58\u5728 ${result.existed} \u4E2A`
      ];
      if (result.merged > 0) parts.push(`\u540C\u540D\u8D26\u6237\u5DF2\u5408\u5E76 ${result.merged} \u4E2A`);
      if (result.failed.length > 0) parts.push(`\u5931\u8D25 ${result.failed.length} \u4E2A`);
      if (result.truncated) parts.push("\u6570\u636E\u8FC7\u591A\uFF0C\u4EC5\u626B\u63CF\u524D 1 \u4E07\u6761");
      return deps.refresh(parts.join("\uFF0C"));
    } catch (error) {
      return deps.refresh(`\u8D26\u6237\u540C\u6B65\u5931\u8D25\uFF1A${deps.describe(error)}`);
    }
  }
  if (actionId === "repair-open") return openEditor(deps, value);
  if (actionId === "change-open") return openEditor(deps, value, { mode: "modify" });
  if (actionId === "repair-account" || actionId === "repair-destination" || actionId === "repair-category") {
    const draft = loadDraft();
    if (!draft) return { type: "showMessage", text: "\u8BF7\u5148\u9009\u62E9\u4E00\u6761\u8D26\u5355" };
    const chosen = String(value ?? "").trim();
    if (!chosen) return { type: "showMessage", text: "\u6CA1\u6709\u6536\u5230\u9009\u62E9\u7ED3\u679C" };
    const patch = {};
    if (actionId === "repair-account") patch.sourceAccountId = chosen;
    if (actionId === "repair-destination") patch.destinationAccountId = chosen;
    if (actionId === "repair-category") {
      patch.categoryId = chosen === CATEGORY_AUTO ? void 0 : chosen;
    }
    return openEditor(deps, String(draft.billId), patch);
  }
  if (actionId === "repair-save" || actionId === "change-save") {
    const draft = loadDraft();
    if (!draft) return { type: "showMessage", text: "\u7F16\u8F91\u8349\u7A3F\u5DF2\u4E22\u5931\uFF0C\u8BF7\u91CD\u65B0\u9009\u62E9\u8D26\u5355" };
    const missing = needConfig(deps);
    if (missing) return missing;
    const mode = actionId === "change-save" ? "modify" : draft.mode ?? "repair";
    try {
      const state = loadState();
      const client = createClient(deps.readConfig());
      const outcome = mode === "modify" ? await applyModify(client, deps.readDefaults(), state, draft) : await applyRepair(client, deps.readDefaults(), state, draft);
      if (!outcome.ok) {
        return openEditor(deps, String(draft.billId), { mode }, outcome.reason ?? "\u4FDD\u5B58\u5931\u8D25");
      }
      clearDraft();
      if (mode === "modify") return deps.refresh("\u5DF2\u628A\u4E0A\u6E38\u53D8\u66F4\u66F4\u65B0\u5230\u76EE\u6807\u7AEF");
      return deps.refresh(
        outcome.skipped ? `\u8BE5\u8D26\u5355\u5DF2\u8DF3\u8FC7\uFF1A${outcome.reason ?? "\u65E0\u9700\u63A8\u9001"}` : "\u5DF2\u91CD\u63A8 1 \u6761\u8D26\u5355"
      );
    } catch (error) {
      return openEditor(deps, String(draft.billId), { mode }, deps.describe(error));
    }
  }
  if (actionId === "repair-cancel") {
    clearDraft();
    return deps.refresh();
  }
  if (actionId === "repair-ignore" || actionId === "change-ignore") {
    const draft = loadDraft();
    if (!draft) return deps.refresh("\u6CA1\u6709\u6B63\u5728\u7F16\u8F91\u7684\u8D26\u5355");
    const state = loadState();
    if (actionId === "change-ignore" || draft.mode === "modify") {
      removeChanged(state, draft.billId);
      saveState(state);
      clearDraft();
      return deps.refresh(`\u5DF2\u5FFD\u7565\u8D26\u5355 #${draft.billId} \u7684\u4E0A\u6E38\u53D8\u66F4`);
    }
    const item = state.pending.find((row) => row.bill.billId === draft.billId);
    if (item) {
      state.pending = state.pending.filter((row) => row.bill.billId !== draft.billId);
      addSkipped(state, draft.billId, "manual-ignore", item.reason || "\u7528\u6237\u5FFD\u7565");
      saveState(state);
    }
    clearDraft();
    return deps.refresh(`\u8D26\u5355 #${draft.billId} \u5DF2\u79FB\u5165\u300C\u5DF2\u8DF3\u8FC7\u300D`);
  }
  if (actionId === "skip-open") {
    const billId = Number(value);
    const state = loadState();
    const item = state.skipped.find((row) => row.billId === billId);
    if (!item) return deps.refresh("\u8BE5\u8D26\u5355\u5DF2\u4E0D\u5728\u5DF2\u8DF3\u8FC7\u5217\u8868");
    return { type: "refreshUi", root: buildSkippedView(item) };
  }
  if (actionId === "skip-retry") {
    const billId = Number(value);
    const state = loadState();
    const result = restoreSkipped(state, billId);
    if (!result.ok) return deps.refresh(result.reason ?? "\u65E0\u6CD5\u91CD\u65B0\u5C1D\u8BD5");
    return openEditor(deps, String(billId));
  }
  if (actionId === "skip-drop") {
    const billId = Number(value);
    const state = loadState();
    state.skipped = state.skipped.filter((row) => row.billId !== billId);
    saveState(state);
    return deps.refresh(`\u8D26\u5355 #${billId} \u5DF2\u79FB\u51FA\u300C\u5DF2\u8DF3\u8FC7\u300D`);
  }
  if (actionId === "clear-skipped") {
    const state = loadState();
    const removed = clearManualIgnores(state);
    return deps.refresh(removed > 0 ? `\u5DF2\u6E05\u7406 ${removed} \u6761\u624B\u52A8\u5FFD\u7565` : "\u6CA1\u6709\u53EF\u6E05\u7406\u7684\u624B\u52A8\u5FFD\u7565");
  }
  return null;
}

// ezbookkeeping/eb-config.ts
var SLOT_BASE_URL = "ebBaseUrl";
var SLOT_TOKEN = "ebToken";
var SLOT_LOGIN = "ebLoginName";
var SLOT_PASSWORD = "ebPassword";
var SLOT_PASSCODE = "ebPasscode";
var SLOT_TIMEZONE = "ebTimezone";
var SLOT_ACCOUNT = "defaultAccountName";
var SLOT_EXPENSE = "defaultExpenseCategory";
var SLOT_INCOME = "defaultIncomeCategory";
var DEFAULT_TIMEZONE = "Asia/Shanghai";
function credential(name) {
  return (ctx.credentials.get(name) ?? "").trim();
}
function readConfig() {
  return {
    baseUrl: credential(SLOT_BASE_URL),
    token: credential(SLOT_TOKEN),
    timezone: credential(SLOT_TIMEZONE) || DEFAULT_TIMEZONE
  };
}
function readDefaults() {
  return {
    account: credential(SLOT_ACCOUNT),
    expenseCategory: credential(SLOT_EXPENSE),
    incomeCategory: credential(SLOT_INCOME)
  };
}
function isConfigured() {
  const cfg = readConfig();
  return cfg.baseUrl.length > 0 && cfg.token.length > 0;
}
function messageOf2(error) {
  if (error && typeof error === "object" && "message" in error) {
    return String(error.message);
  }
  return String(error);
}

// ezbookkeeping/eb-login.ts
var PENDING_2FA_FILE = "pending-2fa.json";
var PENDING_2FA_TTL_MS = 5 * 6e4;
function needForm(message) {
  return {
    type: "needInput",
    prompt: message || "\u8FDE\u63A5\u81EA\u5EFA ezBookkeeping",
    fields: [
      {
        name: SLOT_BASE_URL,
        displayName: "ezBookkeeping \u5730\u5740",
        secret: false,
        hint: "\u5982 http://192.168.1.10:8080\uFF08\u624B\u673A\u8BF7\u586B\u7535\u8111/\u670D\u52A1\u5668\u7684\u5C40\u57DF\u7F51\u5730\u5740\uFF09"
      },
      {
        name: SLOT_LOGIN,
        displayName: "\u8D26\u53F7 / \u90AE\u7BB1\uFF08\u63A8\u8350\uFF09",
        secret: false,
        hint: "ezBookkeeping \u767B\u5F55\u8D26\u53F7\uFF1B\u4E0E\u5BC6\u7801\u4E00\u8D77\u4F7F\u7528\uFF0CToken \u8FC7\u671F\u53EF\u81EA\u52A8\u91CD\u65B0\u767B\u5F55"
      },
      {
        name: SLOT_PASSWORD,
        displayName: "\u5BC6\u7801",
        secret: true,
        hint: "\u4EC5\u4FDD\u5B58\u5728\u672C\u673A\u51ED\u636E\u4E2D\uFF1B\u8D26\u53F7\u542F\u7528\u4E24\u6B65\u9A8C\u8BC1\u65F6\u4F1A\u7EE7\u7EED\u8981\u6C42\u8F93\u5165\u52A8\u6001\u7801"
      },
      {
        name: SLOT_TOKEN,
        displayName: "API Token\uFF08\u9AD8\u7EA7\uFF0C\u53EF\u9009\uFF09",
        secret: true,
        hint: "\u53EF\u7559\u7A7A\uFF1B\u586B\u5199\u540E\u4F18\u5148\u7528 Token\u3002ezBookkeeping \u7F51\u9875\u7AEF\u4E0D\u5C55\u793A Token\uFF0C\u4E00\u822C\u4E0D\u9700\u8981\u586B"
      },
      {
        name: SLOT_ACCOUNT,
        displayName: "\u9ED8\u8BA4\u8D26\u6237\uFF08\u53EF\u9009\uFF09",
        secret: false,
        hint: "\u8D26\u6237\u540D\u5339\u914D\u4E0D\u4E0A\u65F6\u4F7F\u7528\uFF1B\u7559\u7A7A\u5219\u8FD9\u7C7B\u8D26\u5355\u8FDB\u5165\u5F85\u91CD\u8BD5"
      },
      {
        name: SLOT_EXPENSE,
        displayName: "\u9ED8\u8BA4\u652F\u51FA\u5206\u7C7B\uFF08\u53EF\u9009\uFF09",
        secret: false,
        hint: "\u5206\u7C7B\u7F3A\u5931\u4E14\u81EA\u52A8\u521B\u5EFA\u5931\u8D25\u65F6\u4F7F\u7528\uFF1B\u7559\u7A7A\u7528\u652F\u51FA\u5206\u7C7B\u7B2C\u4E00\u9879"
      },
      {
        name: SLOT_INCOME,
        displayName: "\u9ED8\u8BA4\u6536\u5165\u5206\u7C7B\uFF08\u53EF\u9009\uFF09",
        secret: false,
        hint: "\u540C\u4E0A\uFF0C\u6536\u5165\u65B9\u5411"
      }
    ]
  };
}
function needPasscode(message) {
  return {
    type: "needInput",
    prompt: message || "\u8BE5\u8D26\u53F7\u542F\u7528\u4E86\u4E24\u6B65\u9A8C\u8BC1",
    fields: [
      {
        name: SLOT_PASSCODE,
        displayName: "\u4E24\u6B65\u9A8C\u8BC1\u7801",
        secret: true,
        hint: "\u8F93\u5165\u8BA4\u8BC1\u5668 App \u5F53\u524D\u7684 6 \u4F4D\u52A8\u6001\u7801\uFF1B\u4E5F\u53EF\u5728\u7F51\u9875\u7AEF\u5173\u95ED\u4E24\u6B65\u9A8C\u8BC1\u540E\u91CD\u65B0\u767B\u5F55"
      }
    ]
  };
}
function readPending() {
  try {
    const raw = ctx.files.read(PENDING_2FA_FILE);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}
function clearPending() {
  try {
    ctx.files.write(PENDING_2FA_FILE, "");
  } catch {
  }
}
function saveConfig(baseUrl, timezone, token, form) {
  ctx.credentials.put(SLOT_BASE_URL, baseUrl);
  ctx.credentials.put(SLOT_TOKEN, token);
  ctx.credentials.put(SLOT_TIMEZONE, timezone);
  ctx.credentials.put(SLOT_LOGIN, String(form[SLOT_LOGIN] ?? credential(SLOT_LOGIN)).trim());
  ctx.credentials.put(SLOT_PASSWORD, String(form[SLOT_PASSWORD] ?? credential(SLOT_PASSWORD)));
  ctx.credentials.put(SLOT_ACCOUNT, String(form[SLOT_ACCOUNT] ?? credential(SLOT_ACCOUNT)));
  ctx.credentials.put(SLOT_EXPENSE, String(form[SLOT_EXPENSE] ?? credential(SLOT_EXPENSE)));
  ctx.credentials.put(SLOT_INCOME, String(form[SLOT_INCOME] ?? credential(SLOT_INCOME)));
  const state = loadState();
  state.reconciledAt = 0;
  logLine(state, "i", "\u5DF2\u4FDD\u5B58 ezBookkeeping \u8FDE\u63A5\u914D\u7F6E");
}
async function submitCredentials(form) {
  const baseUrl = String(form[SLOT_BASE_URL] ?? credential(SLOT_BASE_URL)).trim();
  const token = String(form[SLOT_TOKEN] ?? credential(SLOT_TOKEN)).trim();
  const loginName = String(form[SLOT_LOGIN] ?? credential(SLOT_LOGIN)).trim();
  const password = String(form[SLOT_PASSWORD] ?? credential(SLOT_PASSWORD));
  if (!baseUrl) return needForm("\u5730\u5740\u4E0D\u80FD\u4E3A\u7A7A");
  const timezone = credential(SLOT_TIMEZONE) || DEFAULT_TIMEZONE;
  if (token) {
    try {
      await createClient({ baseUrl, token, timezone }).version();
    } catch (error) {
      if (error instanceof EbAuthError) return needForm(messageOf2(error));
      return needForm(`\u8FDE\u4E0D\u4E0A ezBookkeeping\uFF1A${messageOf2(error)}`);
    }
    saveConfig(baseUrl, timezone, token, form);
    return { type: "success" };
  }
  if (!loginName || !password) {
    return needForm("\u8BF7\u586B\u5199\u8D26\u53F7\u548C\u5BC6\u7801\uFF0C\u6216\u76F4\u63A5\u586B API Token");
  }
  try {
    const result = await loginWithPassword(baseUrl, timezone, loginName, password);
    if (result.need2FA) {
      const pending = {
        token: result.token,
        baseUrl,
        timezone,
        at: Date.now(),
        form
      };
      ctx.files.write(PENDING_2FA_FILE, JSON.stringify(pending));
      return needPasscode("\u8D26\u53F7\u542F\u7528\u4E86\u4E24\u6B65\u9A8C\u8BC1\uFF0C\u8BF7\u8F93\u5165\u52A8\u6001\u7801");
    }
    await createClient({ baseUrl, token: result.token, timezone }).version();
    saveConfig(baseUrl, timezone, result.token, form);
    clearPending();
    return { type: "success" };
  } catch (error) {
    if (error instanceof EbAuthError) return needForm(messageOf2(error));
    return needForm(`\u767B\u5F55\u5931\u8D25\uFF1A${messageOf2(error)}`);
  }
}
async function submitPasscode(form) {
  const pending = readPending();
  if (!pending || Date.now() - pending.at > PENDING_2FA_TTL_MS) {
    clearPending();
    return needForm("\u4E24\u6B65\u9A8C\u8BC1\u5DF2\u8D85\u65F6\uFF0C\u8BF7\u91CD\u65B0\u8F93\u5165\u8D26\u53F7\u5BC6\u7801");
  }
  const passcode = String(form[SLOT_PASSCODE] ?? "").trim();
  if (!passcode) return needPasscode("\u9A8C\u8BC1\u7801\u4E0D\u80FD\u4E3A\u7A7A");
  try {
    const token = await loginTwoFactor(pending.baseUrl, pending.timezone, pending.token, passcode);
    await createClient({ baseUrl: pending.baseUrl, token, timezone: pending.timezone }).version();
    saveConfig(pending.baseUrl, pending.timezone, token, pending.form);
    clearPending();
    return { type: "success" };
  } catch (error) {
    return needPasscode(messageOf2(error));
  }
}
async function login(inputs, options) {
  const form = inputs ?? {};
  const intent = options?.intent ?? "submit";
  if (intent === "restart") {
    clearPending();
    return needForm("");
  }
  if (Object.prototype.hasOwnProperty.call(form, SLOT_PASSCODE)) {
    return submitPasscode(form);
  }
  return submitCredentials(form);
}
async function tryRelogin() {
  const baseUrl = credential(SLOT_BASE_URL);
  const loginName = credential(SLOT_LOGIN);
  const password = credential(SLOT_PASSWORD);
  if (!baseUrl || !loginName || !password) return false;
  try {
    const result = await loginWithPassword(
      baseUrl,
      credential(SLOT_TIMEZONE) || DEFAULT_TIMEZONE,
      loginName,
      password
    );
    if (result.need2FA) return false;
    ctx.credentials.put(SLOT_TOKEN, result.token);
    return true;
  } catch {
    return false;
  }
}
function logout() {
  ctx.credentials.clear();
  clearPending();
  resetState();
}

// ezbookkeeping/main.ts
function describeOutcome(outcome) {
  if (outcome.dryRun) {
    return `\u5C06\u63A8\u9001 ${outcome.pushed} \u6761\uFF0C\u8DF3\u8FC7 ${outcome.skipped}\uFF0C\u53D8\u66F4 ${outcome.changed}`;
  }
  const parts = [`\u63A8\u9001 ${outcome.pushed} \u6761`];
  if (outcome.skipped > 0) parts.push(`\u8DF3\u8FC7 ${outcome.skipped}`);
  if (outcome.changed > 0) parts.push(`\u53D8\u66F4 ${outcome.changed}`);
  if (outcome.failed > 0) parts.push(`\u5931\u8D25 ${outcome.failed}`);
  return parts.join("\uFF0C");
}
function statusWith(toast) {
  const state = loadState();
  const cfg = readConfig();
  const accountNames = state.accountNames ?? {};
  return {
    configured: isConfigured(),
    baseUrl: cfg.baseUrl,
    lastRun: state.lastRun.at > 0 ? state.lastRun : null,
    pending: state.pending.length,
    skipped: state.skipped.length,
    changed: Object.keys(state.changed ?? {}).length,
    consumedSeq: state.consumedSeq,
    datasetSeq: state.datasetSeq,
    unresolved: state.unresolved,
    accountSync: state.scannedAt ? { scannedAt: state.scannedAt, accounts: Object.keys(accountNames).length } : null,
    logs: state.logs.slice(0, 8),
    toast
  };
}
async function runWithRelogin(dryRun) {
  try {
    return await runSync(readConfig(), readDefaults(), dryRun);
  } catch (error) {
    if (!(error instanceof EbAuthError)) throw error;
    if (!await tryRelogin()) throw error;
    return await runSync(readConfig(), readDefaults(), dryRun);
  }
}
async function authState() {
  if (!isConfigured()) return { state: "loggedOut" };
  return { state: "loggedIn", accountName: credential(SLOT_LOGIN) || readConfig().baseUrl };
}
async function fetch(_date) {
  if (!isConfigured()) {
    return {
      status: "failure",
      message: "\u5C1A\u672A\u914D\u7F6E ezBookkeeping\uFF0C\u8BF7\u5148\u70B9\u300C\u767B\u5F55\u300D\u586B\u5199\u5730\u5740\u4E0E\u8D26\u53F7\u5BC6\u7801"
    };
  }
  try {
    const outcome = await runWithRelogin(false);
    if (outcome.failed > 0) {
      return {
        status: "failure",
        message: `${outcome.failed} \u7B14\u8D26\u5355\u63A8\u9001\u5931\u8D25\uFF08\u8D26\u6237/\u5206\u7C7B\u672A\u5339\u914D\u6216\u76EE\u6807\u7AEF\u62A5\u9519\uFF09\uFF0C\u8BE6\u89C1\u8BE6\u60C5\u9875\u65E5\u5FD7`
      };
    }
    if (outcome.pushed === 0) return [];
    return [{ metricKey: "EB_SYNCED", value: outcome.pushed }];
  } catch (error) {
    const message = messageOf2(error);
    if (error instanceof DatasetMissingError) {
      return { status: "empty", reason: message };
    }
    if (error instanceof DatasetNotGrantedError) {
      return { status: "failure", message };
    }
    if (error instanceof EbAuthError) {
      return { status: "authRequired", message };
    }
    if (ctx.http.lastError() === "timeout") {
      return { status: "temporary", message };
    }
    return { status: "failure", message };
  }
}
async function health() {
  if (!isConfigured()) {
    return { status: "degraded", message: "\u5C1A\u672A\u914D\u7F6E ezBookkeeping \u5730\u5740\u4E0E\u767B\u5F55\u4FE1\u606F" };
  }
  try {
    await createClient(readConfig()).version();
    return { status: "healthy" };
  } catch (error) {
    return { status: "degraded", message: messageOf2(error) };
  }
}
function detailUi() {
  return buildRoot(statusWith(), loadState());
}
function headerUi() {
  return buildHeader(statusWith());
}
async function webPage(_options) {
  const baseUrl = readConfig().baseUrl;
  return { external: baseUrl || null };
}
function refreshRoot(toast) {
  return { type: "refreshUi", root: buildRoot(statusWith(toast), loadState()) };
}
async function taskStep(request) {
  if (request.kind !== "sync-bills") return { finished: true };
  if (!isConfigured()) {
    return { failed: true, message: "\u5C1A\u672A\u914D\u7F6E ezBookkeeping\uFF0C\u8BF7\u5148\u70B9\u300C\u767B\u5F55\u300D" };
  }
  try {
    const outcome = await runSyncTaskStep(
      readConfig(),
      readDefaults(),
      request.cursor,
      request.budgetMs
    );
    return {
      cursor: String(outcome.cursor),
      done: outcome.done,
      message: outcome.message,
      finished: outcome.finished
    };
  } catch (error) {
    return { failed: true, message: messageOf2(error) };
  }
}
async function onAction(actionId, value) {
  const runAction = async (dryRun) => {
    if (!isConfigured()) {
      return { type: "showMessage", text: "\u8BF7\u5148\u70B9\u300C\u767B\u5F55\u300D\u914D\u7F6E\u5730\u5740\u4E0E\u8D26\u53F7\u5BC6\u7801" };
    }
    try {
      const outcome = await runWithRelogin(dryRun);
      if (dryRun) {
        return refreshRoot(describeOutcome(outcome));
      }
      const parts = [describeOutcome(outcome)];
      if (outcome.pendingFull) {
        parts.push(`\u5F85\u4FEE\u590D\u5DF2\u8FBE ${outcome.pending} \u6761\uFF0C\u5148\u5904\u7406\u540E\u518D\u540C\u6B65`);
      } else if (outcome.remaining > 0) {
        parts.push(`\u5269\u4F59 ${outcome.remaining} \u6761\uFF0C\u53EF\u518D\u70B9\u300C\u7ACB\u5373\u540C\u6B65\u300D\u7EE7\u7EED`);
      } else {
        parts.push("\u5DF2\u5168\u90E8\u540C\u6B65");
      }
      return refreshRoot(parts.join("\uFF1B"));
    } catch (error) {
      const message = messageOf2(error);
      const state = loadState();
      logLine(state, "e", `\u540C\u6B65\u5931\u8D25\uFF1A${message}`);
      return refreshRoot(message);
    }
  };
  const handled = await handleAction(actionId, value, {
    readConfig,
    readDefaults,
    configured: isConfigured(),
    refresh: refreshRoot,
    describe: messageOf2,
    runSync: runAction
  });
  return handled ?? { type: "noop" };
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
  taskStep,
  webPage
};
