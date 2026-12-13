// shared-src/bills/contract.ts
var BILLS_KEY = "bills";
var BILLS_SCHEMA = 1;
var RECORD_ID_PREFIX = "aa-";
function recordIdOf(billId) {
  return `${RECORD_ID_PREFIX}${billId}`;
}

// shared-src/accounts/contract.ts
var ACCOUNTS_KEY = "accounts";
var ACCOUNTS_SCHEMA = 1;
var ACCOUNT_RECORD_PREFIX = "aa-asset-";
var KIND_BY_TYPE = {
  NORMAL: "asset",
  CREDIT: "credit",
  BORROWER: "receivable",
  CREDITOR: "payable"
};
function accountRecordId(assetId) {
  return `${ACCOUNT_RECORD_PREFIX}${assetId}`;
}
function normalizeAccount(raw) {
  const assetId = Number(raw.id ?? 0);
  const name = (raw.name ?? "").trim();
  if (!Number.isFinite(assetId) || assetId <= 0 || !name) return null;
  const type = (raw.type ?? "").trim().toUpperCase() || "NORMAL";
  const code = (raw.currency ?? "").trim().toUpperCase();
  return {
    source: "autoaccounting",
    assetId,
    name,
    kind: KIND_BY_TYPE[type] ?? "asset",
    type,
    currency: /^[A-Z]{3}$/.test(code) ? code : "CNY"
  };
}

// shared-src/bills/normalize.ts
var REVISION_FIELDS = [
  "billId",
  "type",
  "money",
  "fee",
  "time",
  "currency",
  "shopName",
  "shopItem",
  "cateName",
  "accountNameFrom",
  "accountNameTo",
  "bookName",
  "app",
  "channel",
  "tags",
  "remark",
  "state"
];
function currencyCode(raw) {
  const text = (raw ?? "").trim();
  if (!text) return "";
  if (!text.startsWith("{")) return text.toUpperCase();
  try {
    const value = JSON.parse(text);
    return typeof value.code === "string" ? value.code.trim().toUpperCase() : "";
  } catch {
    return "";
  }
}
function roundMoney(value) {
  return Math.round(value * 100) / 100;
}
function shouldInclude(raw) {
  const state = (raw.state ?? "").trim();
  if (state !== "Edited" && state !== "Synced") return false;
  if (typeof raw.groupId === "number" && raw.groupId !== -1) return false;
  if (currencyCode(raw.currency) !== "CNY") return false;
  return typeof raw.money === "number" && raw.money > 0;
}
function inWindow(timeMs, nowMs, windowDays) {
  if (windowDays <= 0) return true;
  return timeMs >= nowMs - windowDays * 864e5;
}
function normalize(raw) {
  if (typeof raw.id !== "number" || raw.id <= 0) return null;
  if (typeof raw.time !== "number" || raw.time <= 0) return null;
  return {
    source: "autoaccounting",
    billId: raw.id,
    type: (raw.type ?? "").trim(),
    money: roundMoney(raw.money ?? 0),
    fee: roundMoney(raw.fee ?? 0),
    time: raw.time,
    currency: "CNY",
    shopName: (raw.shopName ?? "").trim(),
    shopItem: (raw.shopItem ?? "").trim(),
    cateName: (raw.cateName ?? "").trim(),
    accountNameFrom: (raw.accountNameFrom ?? "").trim(),
    accountNameTo: (raw.accountNameTo ?? "").trim(),
    bookName: (raw.bookName ?? "").trim(),
    app: (raw.app ?? "").trim(),
    channel: (raw.channel ?? "").trim(),
    tags: (raw.tags ?? "").trim(),
    remark: (raw.remark ?? "").trim(),
    state: "Edited",
    revision: ""
  };
}
function computeRevision(data, sha256) {
  const canonical = {};
  for (const field of REVISION_FIELDS) {
    canonical[field] = data[field];
  }
  const bytes = textToUtf8(JSON.stringify(canonical));
  return sha256(bytes).substring(0, 16);
}
function withRevision(data, sha256) {
  return { ...data, revision: computeRevision(data, sha256) };
}
function sortBills(bills) {
  return [...bills].sort((a, b) => a.time === b.time ? a.billId - b.billId : a.time - b.time);
}
function keepLatest(bills, max) {
  if (max <= 0 || bills.length <= max) return sortBills(bills);
  return sortBills(bills).slice(bills.length - max);
}
function textToUtf8(text) {
  const out = [];
  for (let i = 0; i < text.length; i++) {
    let code = text.charCodeAt(i);
    if (code < 128) {
      out.push(code);
    } else if (code < 2048) {
      out.push(192 | code >> 6, 128 | code & 63);
    } else if (code >= 55296 && code <= 56319 && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 56320 && next <= 57343) {
        code = 65536 + (code - 55296 << 10) + (next - 56320);
        i++;
        out.push(
          240 | code >> 18,
          128 | code >> 12 & 63,
          128 | code >> 6 & 63,
          128 | code & 63
        );
        continue;
      }
      out.push(239, 191, 189);
    } else if (code >= 56320 && code <= 57343) {
      out.push(239, 191, 189);
    } else {
      out.push(224 | code >> 12, 128 | code >> 6 & 63, 128 | code & 63);
    }
  }
  return out;
}

// autoaccounting/ui.ts
function formatTime(ms) {
  if (!ms) return "\u2014";
  const d = new Date(ms);
  const pad = (v) => v < 10 ? `0${v}` : String(v);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(
    d.getMinutes()
  )}`;
}
function buildDetail(status2) {
  const run = status2.lastRun;
  const children = [];
  if (status2.toast) {
    children.push({ type: "text", body: status2.toast, tone: "warn", card: false });
  }
  children.push({
    type: "statusCard",
    label: "\u6570\u636E\u5171\u4EAB",
    value: "\u8D26\u5355\u6D41\u6C34 \xB7 bills.v1 / \u8D26\u6237\u6E05\u5355 \xB7 accounts.v1",
    tone: "ok",
    detail: "\u5DF2\u6574\u7406\uFF08Edited / Synced\uFF09\u7684\u4EBA\u6C11\u5E01\u8D26\u5355\u4E0E\u8D26\u6237\u6E05\u5355\u4F1A\u53D1\u5E03\u5230\u6570\u636E\u96C6\uFF0C\u7531\u5176\u4ED6\u63D2\u4EF6\u6388\u6743\u8BFB\u53D6"
  });
  children.push({
    type: "keyValue",
    entries: [
      { key: "\u81EA\u52A8\u8BB0\u8D26\u5730\u5740", value: status2.baseUrl },
      { key: "\u4E0A\u6B21\u53D1\u5E03", value: run ? formatTime(run.at) : "\u5C1A\u672A\u53D1\u5E03" },
      { key: "\u4E0A\u6B21\u7ED3\u679C", value: run ? run.message : "\u2014" },
      { key: "\u62C9\u53D6 / \u53D8\u66F4 / \u5199\u5165", value: run ? `${run.pulled} / ${run.changed} / ${run.published}` : "\u2014" },
      {
        key: "\u8D26\u5355\u6570\u636E\u96C6",
        value: status2.dataset ? `${status2.dataset.recordCount} \u6761 \xB7 \u6E38\u6807 ${status2.dataset.lastSeq}` : "\u6682\u65E0\u6570\u636E"
      },
      {
        key: "\u8D26\u6237\u6570\u636E\u96C6",
        value: status2.accountsDataset ? `${status2.accountsDataset.recordCount} \u4E2A` : "\u6682\u65E0\u6570\u636E"
      }
    ]
  });
  if (run?.accountsMessage) {
    children.push({
      type: "text",
      body: `\u8D26\u6237\u6E05\u5355\u53D1\u5E03\u5931\u8D25\uFF1A${run.accountsMessage}`,
      tone: "warn",
      card: false
    });
  }
  const dataset = status2.dataset;
  const accountCount = run?.accounts;
  children.push({
    type: "column",
    card: true,
    title: "\u53D1\u5E03\u72B6\u6001",
    widget: { id: "aa-publish-status", title: "\u53D1\u5E03\u72B6\u6001", size: "large" },
    children: [
      {
        type: "keyValue",
        entries: [
          { key: "\u81EA\u52A8\u8BB0\u8D26\u5730\u5740", value: status2.baseUrl },
          { key: "\u4E0A\u6B21\u53D1\u5E03", value: run ? formatTime(run.at) : "\u5C1A\u672A\u53D1\u5E03" },
          { key: "\u4E0A\u6B21\u7ED3\u679C", value: run ? run.message : "\u2014" },
          {
            key: "\u62C9\u53D6 / \u53D8\u66F4 / \u5199\u5165",
            value: run ? `${run.pulled} / ${run.changed} / ${run.published}` : "\u2014"
          },
          {
            key: "\u8D26\u5355\u6570\u636E\u96C6",
            value: dataset ? `${dataset.recordCount} \u6761 \xB7 \u6E38\u6807 ${dataset.lastSeq}` : "\u6682\u65E0\u6570\u636E"
          },
          {
            key: "\u8D26\u6237\u6570\u636E\u96C6",
            value: status2.accountsDataset ? `${status2.accountsDataset.recordCount} \u4E2A` : "\u6682\u65E0\u6570\u636E"
          },
          {
            key: "\u8D26\u6237\u6E05\u5355",
            value: accountCount === void 0 ? "\u2014" : accountCount > 0 ? `\u5DF2\u53D1\u5E03 ${accountCount} \u4E2A` : "\u6CA1\u6709\u53EF\u53D1\u5E03\u7684\u8D26\u6237"
          }
        ]
      },
      {
        type: "row",
        children: [
          { type: "button", label: "\u7ACB\u5373\u53D1\u5E03", actionId: "publish-now", primary: true },
          { type: "button", label: "\u9884\u89C8", actionId: "dry-run" }
        ]
      }
    ]
  });
  children.push({
    type: "row",
    children: [{ type: "button", label: "\u91CD\u5EFA\u7D22\u5F15", actionId: "reset-index" }]
  });
  children.push({
    type: "text",
    body: "\u672C\u63D2\u4EF6\u5FC5\u987B\u4E0E\u81EA\u52A8\u8BB0\u8D26\u5B89\u88C5\u5728\u540C\u4E00\u53F0\u624B\u673A\u4E0A\uFF1B\u684C\u9762\u7AEF\u53EA\u80FD\u67E5\u770B\uFF0C\u65E0\u6CD5\u8BFB\u53D6\u624B\u673A\u4E0A\u7684\u81EA\u52A8\u8BB0\u8D26\u6570\u636E\u3002",
    tone: "neutral",
    card: false
  });
  if (status2.logs.length > 0) {
    children.push({
      type: "collapsible",
      title: "\u6700\u8FD1\u65E5\u5FD7",
      collapsed: true,
      summary: `${status2.logs.length} \u6761`,
      children: [
        {
          type: "text",
          card: false,
          body: status2.logs.map((line) => `${formatTime(line.at)} [${line.level}] ${line.text}`).join("\n")
        }
      ]
    });
  }
  return { type: "column", children };
}

// autoaccounting/main.ts
var DEFAULT_BASE_URL = "http://127.0.0.1:52045";
var SYNC_WINDOW_DAYS = 0;
var MAX_PUBLISH_RECORDS = 2e4;
var PUBLISH_BATCH = 400;
var INDEX_FILE = "publish-index.json";
var LAST_RUN_FILE = "last-run.json";
var LOG_FILE = "log.json";
function log(level, text) {
  try {
    const lines = readJson(LOG_FILE, []);
    lines.unshift({ at: Date.now(), level, text });
    writeJson(LOG_FILE, lines.slice(0, 20));
  } catch {
  }
  try {
    if (level === "e") ctx.log.e("autoaccounting", text);
    else if (level === "w") ctx.log.w("autoaccounting", text);
    else ctx.log.i("autoaccounting", text);
  } catch {
  }
}
function readJson(file, fallback) {
  try {
    const text = ctx.files.read(file);
    if (!text) return fallback;
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}
function writeJson(file, value) {
  ctx.files.write(file, JSON.stringify(value));
}
function readIndex() {
  const index = readJson(INDEX_FILE, { version: 1, lastSeq: 0, entries: {} });
  if (!index || typeof index !== "object" || !index.entries) {
    return { version: 1, lastSeq: 0, entries: {} };
  }
  return index;
}
function baseUrl() {
  const override = ctx.credentials.get("aaBaseUrl");
  return override && override.trim() || DEFAULT_BASE_URL;
}
function sha256Of(bytes) {
  return ctx.crypto.sha256Hex(bytes);
}
async function probe() {
  try {
    const res = await ctx.http.get(`${baseUrl()}/`, { timeoutMs: 3e3 });
    return res.ok;
  } catch {
    return false;
  }
}
async function pullBills() {
  const url = `${baseUrl()}/bill/range?start=0&end=${Date.now()}`;
  let res;
  try {
    res = await ctx.http.get(url, { timeoutMs: 3e4 });
  } catch (error) {
    const kind = ctx.http.lastError();
    throw new Error(
      kind === "connect" || kind === "dns" ? "\u81EA\u52A8\u8BB0\u8D26\u672C\u5730\u670D\u52A1\u672A\u54CD\u5E94\uFF08\u672C\u63D2\u4EF6\u9700\u4E0E\u81EA\u52A8\u8BB0\u8D26\u540C\u673A\u8FD0\u884C\uFF09" : `\u8BF7\u6C42\u81EA\u52A8\u8BB0\u8D26\u5931\u8D25\uFF1A${messageOf(error)}`
    );
  }
  if (!res.ok) {
    throw new Error(
      res.status === 403 ? "\u81EA\u52A8\u8BB0\u8D26\u62D2\u7EDD\u4E86\u8BBF\u95EE\uFF08\u4EC5\u5141\u8BB8\u672C\u673A 127.0.0.1\uFF0C\u8BF7\u786E\u8BA4\u4E8C\u8005\u5728\u540C\u4E00\u53F0\u624B\u673A\uFF09" : `\u81EA\u52A8\u8BB0\u8D26\u8FD4\u56DE HTTP ${res.status}`
    );
  }
  const body = res.json;
  if (!body || body.code !== 200) {
    throw new Error(`\u81EA\u52A8\u8BB0\u8D26\u8FD4\u56DE\u5F02\u5E38\uFF1A${body?.msg ?? "\u54CD\u5E94\u4E0D\u662F\u6709\u6548 JSON"}`);
  }
  if (!Array.isArray(body.data)) {
    throw new Error("\u81EA\u52A8\u8BB0\u8D26\u54CD\u5E94\u7F3A\u5C11\u8D26\u5355\u6570\u7EC4");
  }
  return body.data;
}
function messageOf(error) {
  if (error && typeof error === "object" && "message" in error) {
    return String(error.message);
  }
  return String(error);
}
async function pullAccounts() {
  let res;
  try {
    res = await ctx.http.get(`${baseUrl()}/assets/list`, { timeoutMs: 1e4 });
  } catch (error) {
    throw new Error(`\u8BF7\u6C42\u8D26\u6237\u6E05\u5355\u5931\u8D25\uFF1A${messageOf(error)}`);
  }
  if (!res.ok) throw new Error(`\u8D26\u6237\u6E05\u5355\u8FD4\u56DE HTTP ${res.status}`);
  const body = res.json;
  if (!body || body.code !== 200) {
    throw new Error(`\u8D26\u6237\u6E05\u5355\u8FD4\u56DE\u5F02\u5E38\uFF1A${body?.msg ?? "\u54CD\u5E94\u4E0D\u662F\u6709\u6548 JSON"}`);
  }
  if (!Array.isArray(body.data)) throw new Error("\u8D26\u6237\u6E05\u5355\u54CD\u5E94\u7F3A\u5C11\u6570\u7EC4");
  const accounts = [];
  for (const item of body.data) {
    const account = normalizeAccount(item);
    if (account) accounts.push(account);
  }
  return accounts;
}
async function publishAccounts() {
  const accounts = await pullAccounts();
  const records = accounts.slice(0, PUBLISH_BATCH).map((account) => ({
    id: accountRecordId(account.assetId),
    at: Date.now(),
    data: account
  }));
  if (accounts.length > records.length) {
    log("w", `\u8D26\u6237 ${accounts.length} \u4E2A\uFF0C\u8D85\u8FC7\u5355\u6279 ${PUBLISH_BATCH}\uFF0C\u4EC5\u53D1\u5E03\u524D ${records.length} \u4E2A`);
  }
  const result = ctx.dataset.publish({
    key: ACCOUNTS_KEY,
    schema: ACCOUNTS_SCHEMA,
    mode: "replace",
    cursor: String(Date.now()),
    records
  });
  return { pulled: accounts.length, published: result.accepted };
}
function datasetInfo(key = BILLS_KEY, schema = BILLS_SCHEMA) {
  try {
    const info = ctx.dataset.info({ provider: ctx.pluginId(), key, schema });
    return { recordCount: info.recordCount, lastSeq: info.lastSeq };
  } catch (error) {
    if (messageOf(error).includes("DATASET_NOT_FOUND")) return null;
    throw error;
  }
}
async function runPublish(dryRun) {
  const now = Date.now();
  const raw = await pullBills();
  const bills = [];
  let skipped = 0;
  for (const item of raw) {
    if (!shouldInclude(item)) continue;
    if (typeof item.time === "number" && !inWindow(item.time, now, SYNC_WINDOW_DAYS)) continue;
    const data = normalize(item);
    if (!data) {
      skipped++;
      continue;
    }
    bills.push(data);
  }
  let info = null;
  try {
    info = datasetInfo();
  } catch (error) {
    throw new Error(`\u8BFB\u53D6\u6570\u636E\u96C6\u72B6\u6001\u5931\u8D25\uFF1A${messageOf(error)}`);
  }
  let index = readIndex();
  const needsFullRepublish = !info || info.recordCount === 0 || info.lastSeq < index.lastSeq;
  if (needsFullRepublish) {
    if (index.lastSeq > 0 || Object.keys(index.entries).length > 0) {
      log("w", "\u6570\u636E\u96C6\u4E3A\u7A7A\u6216\u6E38\u6807\u56DE\u9000\uFF0C\u4E22\u5F03\u672C\u5730\u7D22\u5F15\u5E76\u5168\u91CF\u91CD\u53D1");
    }
    index = { version: 1, lastSeq: 0, entries: {} };
  }
  const revised = bills.map((item) => withRevision(item, sha256Of));
  const changed = revised.filter(
    (item) => index.entries[String(item.billId)]?.rev !== item.revision
  );
  const selected = keepLatest(changed, MAX_PUBLISH_RECORDS);
  if (dryRun) {
    return {
      pulled: raw.length,
      changed: selected.length,
      published: 0,
      lastSeq: index.lastSeq,
      skipped,
      accounts: 0,
      accountsMessage: ""
    };
  }
  let published = 0;
  let lastSeq = index.lastSeq;
  for (let offset = 0; offset < selected.length; offset += PUBLISH_BATCH) {
    const batch = selected.slice(offset, offset + PUBLISH_BATCH);
    const result = ctx.dataset.publish({
      key: BILLS_KEY,
      schema: BILLS_SCHEMA,
      mode: "upsert",
      cursor: String(now),
      records: batch.map((item) => ({
        id: recordIdOf(item.billId),
        at: item.time,
        data: item
      }))
    });
    published += result.accepted;
    lastSeq = result.lastSeq;
    if (result.rejected > 0) {
      log("w", `\u5BBF\u4E3B\u62D2\u7EDD\u4E86 ${result.rejected} \u6761\uFF08\u5355\u6761\u8FC7\u5927\u6216 id \u975E\u6CD5\uFF09`);
    }
  }
  for (const item of selected) {
    index.entries[String(item.billId)] = { rev: item.revision, time: item.time };
  }
  pruneIndex(index, now, SYNC_WINDOW_DAYS);
  index.lastSeq = lastSeq;
  writeJson(INDEX_FILE, index);
  log("i", `\u53D1\u5E03\u5B8C\u6210\uFF1A\u62C9\u53D6 ${raw.length} \u6761\uFF0C\u53D8\u66F4 ${selected.length} \u6761\uFF0C\u5199\u5165 ${published} \u6761`);
  let accounts = 0;
  let accountsMessage = "";
  try {
    accounts = (await publishAccounts()).published;
    log("i", `\u8D26\u6237\u6E05\u5355\u5DF2\u53D1\u5E03 ${accounts} \u4E2A`);
  } catch (error) {
    accountsMessage = messageOf(error);
    log("w", `\u8D26\u6237\u6E05\u5355\u53D1\u5E03\u5931\u8D25\uFF1A${accountsMessage}`);
  }
  const lastRun = {
    at: now,
    pulled: raw.length,
    changed: selected.length,
    published,
    lastSeq,
    message: "OK",
    accounts,
    accountsMessage
  };
  writeJson(LAST_RUN_FILE, lastRun);
  return {
    pulled: raw.length,
    changed: selected.length,
    published,
    lastSeq,
    skipped,
    accounts,
    accountsMessage
  };
}
function pruneIndex(index, now, windowDays) {
  if (windowDays <= 0) return;
  const cutoff = now - (windowDays + 1) * 864e5;
  for (const key of Object.keys(index.entries)) {
    if (index.entries[key].time < cutoff) delete index.entries[key];
  }
}
function status() {
  const lastRun = readJson(LAST_RUN_FILE, null);
  const lines = readJson(LOG_FILE, []);
  let dataset = null;
  let accountsDataset = null;
  try {
    dataset = datasetInfo();
  } catch {
  }
  try {
    accountsDataset = datasetInfo(ACCOUNTS_KEY, ACCOUNTS_SCHEMA);
  } catch {
  }
  return {
    baseUrl: baseUrl(),
    lastRun,
    dataset,
    accountsDataset,
    logs: lines.slice(0, 8)
  };
}
function login() {
  return { type: "failure", message: "\u672C\u63D2\u4EF6\u4E0D\u9700\u8981\u767B\u5F55\uFF0C\u5B89\u88C5\u540E\u5728\u8BE6\u60C5\u9875\u70B9\u300C\u7ACB\u5373\u53D1\u5E03\u300D\u5373\u53EF" };
}
function logout() {
}
function authState() {
  return { state: "loggedIn", accountName: "\u672C\u673A\u670D\u52A1" };
}
async function fetch(_date) {
  try {
    const outcome = await runPublish(false);
    if (outcome.published === 0) return [];
    return [{ metricKey: "AA_PUBLISHED", value: outcome.published }];
  } catch (error) {
    const message = messageOf(error);
    log("e", message);
    const temporary = ctx.http.lastError() === "timeout";
    return temporary ? { status: "temporary", message } : { status: "failure", message };
  }
}
async function health() {
  if (await probe()) return { status: "healthy" };
  return {
    status: "degraded",
    message: "\u81EA\u52A8\u8BB0\u8D26\u672C\u5730\u670D\u52A1\u672A\u54CD\u5E94\uFF08\u9700\u540C\u673A\u8FD0\u884C\u5E76\u4FDD\u6301\u81EA\u52A8\u8BB0\u8D26\u540E\u53F0\u670D\u52A1\u5F00\u542F\uFF09"
  };
}
function detailUi() {
  return buildDetail(status());
}
async function onAction(actionId) {
  if (actionId === "publish-now") {
    try {
      const outcome = await runPublish(false);
      const accountsText = outcome.accounts > 0 ? `\uFF0C\u8D26\u6237 ${outcome.accounts} \u4E2A` : "";
      return {
        type: "refreshUi",
        root: buildDetail({
          ...status(),
          toast: `\u5DF2\u53D1\u5E03 ${outcome.published} \u6761\uFF08\u53D8\u66F4 ${outcome.changed}\uFF09${accountsText}`
        })
      };
    } catch (error) {
      const message = messageOf(error);
      log("e", message);
      return { type: "refreshUi", root: buildDetail({ ...status(), toast: message }) };
    }
  }
  if (actionId === "dry-run") {
    try {
      const outcome = await runPublish(true);
      return {
        type: "showMessage",
        text: `\u5C06\u53D1\u5E03 ${outcome.changed} \u6761\uFF08\u5171\u62C9\u53D6 ${outcome.pulled} \u6761` + (outcome.skipped > 0 ? `\uFF0C\u8DF3\u8FC7\u810F\u6570\u636E ${outcome.skipped} \u6761` : "") + "\uFF09"
      };
    } catch (error) {
      return { type: "showMessage", text: messageOf(error) };
    }
  }
  if (actionId === "reset-index") {
    writeJson(INDEX_FILE, { version: 1, lastSeq: 0, entries: {} });
    log("w", "\u672C\u5730\u7D22\u5F15\u5DF2\u6E05\u7A7A\uFF0C\u4E0B\u4E00\u8F6E\u5C06\u5168\u91CF\u91CD\u53D1");
    return {
      type: "refreshUi",
      root: buildDetail({ ...status(), toast: "\u7D22\u5F15\u5DF2\u6E05\u7A7A\uFF0C\u4E0B\u4E00\u8F6E\u5168\u91CF\u91CD\u53D1" })
    };
  }
  return { type: "noop" };
}
export {
  authState,
  detailUi,
  fetch,
  health,
  login,
  logout,
  onAction
};
