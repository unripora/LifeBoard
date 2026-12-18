// linuxdo/network.ts
var KEY = "network.doh";
var TOGGLE = "doh-toggle";
function enabled() {
  const value = ctx.storage.get(KEY);
  return value === "ech" || value === "cloudflare";
}
function toggle() {
  const next = !enabled();
  if (next && ctx.http.supportsEch !== true) return "\u8BF7\u5347\u7EA7 LifeBoard \u540E\u518D\u5F00\u542F ECH \u76F4\u8FDE";
  try {
    ctx.storage.set(KEY, next ? "ech" : "off");
    if (enabled() === next) return null;
  } catch {
  }
  return "\u7F51\u7EDC\u8BBE\u7F6E\u4FDD\u5B58\u5931\u8D25\uFF0C\u8BF7\u91CD\u8BD5";
}
function networkPanel() {
  const active = enabled();
  const available = ctx.http.supportsEch === true;
  const hint = available ? "\u5361\u7247 HTTP \u76F4\u8FDE\u65F6\u8D70 DoH + ECH\uFF0C\u4EE3\u7406\u4F18\u5148\uFF1B\u4E0B\u6B21\u5237\u65B0\u751F\u6548\u3002\u6C89\u6D78\u9875\u6309\u8BBE\u7F6E\u91CC\u7684\u7F51\u7EDC\u65B9\u6848\u8D70\uFF0CCloudflare \u9A8C\u8BC1\u9700\u624B\u52A8\u5B8C\u6210\u3002" : active ? "\u5BBF\u4E3B\u4E0D\u652F\u6301 ECH\uFF0C\u5361\u7247 HTTP \u8BF7\u6C42\u5DF2\u6682\u505C\u3002\u8BF7\u5347\u7EA7\u5BBF\u4E3B\u6216\u5173\u95ED ECH\u3002" : "\u5347\u7EA7 LifeBoard \u540E\u53EF\u4E3A\u5361\u7247\u5F00\u542F ECH \u76F4\u8FDE\u3002";
  return { type: "column", card: false, children: [
    { type: "text", body: hint, emphasis: "caption", card: false },
    ...available || active ? [{ type: "button", label: active ? "\u5173\u95ED ECH \u76F4\u8FDE" : "\u5F00\u542F ECH \u76F4\u8FDE", actionId: TOGGLE }] : []
  ] };
}
async function cardGet(url) {
  if (!enabled()) return ctx.http.get(url);
  if (ctx.http.supportsEch !== true) throw new Error("\u5F53\u524D\u5BBF\u4E3B\u4E0D\u652F\u6301 ECH");
  const response = await ctx.http.get(url, { doh: "ech", followRedirects: false, timeoutMs: 12e3, retry: false });
  if (response.dnsMode !== "proxy" && response.dnsMode !== "ech") {
    throw new Error("\u5BBF\u4E3B\u672A\u786E\u8BA4\u89E3\u6790\u65B9\u5F0F");
  }
  return response;
}

// linuxdo/forum.ts
var SITE_URL = "https://linux.do";
var TRUST_RULES = {
  // Lv1：站点 trust_level_hint 明确给出的「访问 15 天、浏览 20 个话题、阅读 100 篇帖子」
  1: {
    days: 15,
    topicsAbs: 20,
    topicsPct: 0,
    postsAbs: 100,
    postsPct: 0,
    replies: 0,
    topicsCreated: 0,
    likesReceived: 0,
    likesGiven: 0
  },
  // Lv2：Discourse 默认
  2: {
    days: 15,
    topicsAbs: 20,
    topicsPct: 0,
    postsAbs: 100,
    postsPct: 0,
    replies: 3,
    topicsCreated: 0,
    likesReceived: 1,
    likesGiven: 1
  },
  // Lv3：Discourse 默认（50 天 / 25% 话题 / 25% 帖子 / 回复 10 / 获赞 20 / 给赞 30）
  3: {
    days: 50,
    topicsAbs: 0,
    topicsPct: 0.25,
    postsAbs: 0,
    postsPct: 0.25,
    replies: 10,
    topicsCreated: 0,
    likesReceived: 20,
    likesGiven: 30
  }
};
function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}
function parseJson(text) {
  if (text.length === 0) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
function field(source, key) {
  if (source === null || typeof source !== "object") return void 0;
  return source[key];
}
function numberField(source, key, fallback) {
  const value = field(source, key);
  return typeof value === "number" && isFinite(value) ? value : fallback;
}
function stringField(source, key, fallback) {
  const value = field(source, key);
  return typeof value === "string" && value.length > 0 ? value : fallback;
}
function absoluteUrl(path) {
  if (path.length === 0 || path.indexOf("http") === 0) return path;
  return `${SITE_URL}${path.charAt(0) === "/" ? "" : "/"}${path}`;
}
function avatarUrl(template) {
  return absoluteUrl(template.replace("{size}", "96"));
}
function parseTopics(payload, limit) {
  const topics = field(field(payload, "topic_list"), "topics");
  if (!Array.isArray(topics)) return [];
  const users = field(payload, "users");
  const names = {};
  if (Array.isArray(users)) {
    for (const user of users) {
      const id = numberField(user, "id", -1);
      const username = field(user, "username");
      if (id >= 0 && typeof username === "string") names[String(id)] = username;
    }
  }
  const result = [];
  for (const item of topics) {
    const id = numberField(item, "id", 0);
    const title = stringField(item, "title", "");
    if (id <= 0 || title.length === 0) continue;
    let author = "";
    const posters = field(item, "posters");
    if (Array.isArray(posters)) {
      for (const poster of posters) {
        if (stringField(poster, "description", "").indexOf("Original Poster") < 0) continue;
        author = names[String(numberField(poster, "user_id", -1))] ?? "";
      }
    }
    result.push({
      id,
      title,
      author,
      replies: numberField(item, "posts_count", 1) - 1,
      createdAt: Date.parse(stringField(item, "created_at", "")) || 0
    });
    if (result.length >= limit) break;
  }
  return result;
}
function parseCurrentUser(payload) {
  const user = field(payload, "current_user");
  const username = stringField(user, "username", "");
  if (username.length === 0) return null;
  return {
    id: numberField(user, "id", 0),
    username,
    name: stringField(user, "name", ""),
    avatar: avatarUrl(stringField(user, "avatar_template", "")),
    unreadNotifications: numberField(user, "unread_notifications", 0),
    // 兼容两种形状：站点原生 snake_case 与本地缓存里的 camelCase
    trustLevel: numberField(user, "trust_level", numberField(user, "trustLevel", -1))
  };
}
function parseReadStats(payload) {
  const summary = field(payload, "user_summary") ?? field(payload, "summary");
  if (summary === null || typeof summary !== "object") return null;
  return {
    postsRead: numberField(summary, "posts_read_count", 0),
    topicsEntered: numberField(summary, "topics_entered", 0),
    timeReadSeconds: numberField(summary, "time_read", 0),
    daysVisited: numberField(summary, "days_visited", 0),
    postsReadCount: numberField(summary, "posts_read_count", 0),
    postCount: numberField(summary, "post_count", 0),
    topicCount: numberField(summary, "topic_count", 0),
    likesReceived: numberField(summary, "likes_received", 0),
    likesGiven: numberField(summary, "likes_given", 0)
  };
}
function parseTrustLevel(payload) {
  const level = numberField(field(payload, "user"), "trust_level", -1);
  return level >= 0 && level <= 4 ? level : -1;
}
function parseSiteTotals(payload) {
  const about = field(payload, "about");
  const stats = field(about, "stats");
  const topics = numberField(stats, "topic_count", -1);
  const posts = numberField(stats, "post_count", -1);
  if (topics < 0 || posts < 0) return null;
  return { topics, posts };
}
function parseReadTopics(payload, limit) {
  const topics = field(payload, "topics");
  if (!Array.isArray(topics)) return [];
  const result = [];
  for (const item of topics) {
    const id = numberField(item, "topic_id", numberField(item, "id", 0));
    const title = stringField(item, "title", "");
    if (id <= 0 || title.length === 0) continue;
    result.push({
      id,
      title,
      lastReadAt: Date.parse(stringField(item, "last_read_at", stringField(item, "bumped_at", ""))) || 0,
      replies: numberField(item, "posts_count", 1) - 1
    });
    if (result.length >= limit) break;
  }
  return result;
}
function requirementOf(label, current, required, unit) {
  return { label, current: Math.max(0, Math.round(current)), required, unit };
}
function trustRequirementsOf(level, stats, totals) {
  if (level < 0 || level >= 3 || stats === null) return [];
  const rule = TRUST_RULES[level + 1];
  if (rule === void 0) return [];
  const result = [];
  result.push(requirementOf("\u8BBF\u95EE\u5929\u6570", stats.daysVisited, rule.days, "\u5929"));
  if (rule.topicsAbs > 0) {
    result.push(requirementOf("\u6D4F\u89C8\u8BDD\u9898", stats.topicsEntered, rule.topicsAbs, "\u4E2A"));
  } else if (rule.topicsPct > 0) {
    const required = totals === null ? null : Math.ceil(totals.topics * rule.topicsPct);
    result.push(requirementOf("\u6D4F\u89C8\u8BDD\u9898", stats.topicsEntered, required, "\u4E2A"));
  }
  if (rule.postsAbs > 0) {
    result.push(requirementOf("\u9605\u8BFB\u5E16\u5B50", stats.postsRead, rule.postsAbs, "\u7BC7"));
  } else if (rule.postsPct > 0) {
    const required = totals === null ? null : Math.ceil(totals.posts * rule.postsPct);
    result.push(requirementOf("\u9605\u8BFB\u5E16\u5B50", stats.postsRead, required, "\u7BC7"));
  }
  if (rule.replies > 0) {
    result.push(requirementOf("\u56DE\u590D", stats.postCount, rule.replies, "\u6B21"));
  }
  if (rule.topicsCreated > 0) {
    result.push(requirementOf("\u53D1\u5E03\u8BDD\u9898", stats.topicCount, rule.topicsCreated, "\u4E2A"));
  }
  if (rule.likesReceived > 0) {
    result.push(requirementOf("\u83B7\u8D5E", stats.likesReceived, rule.likesReceived, "\u4E2A"));
  }
  if (rule.likesGiven > 0) {
    result.push(requirementOf("\u7ED9\u8D5E", stats.likesGiven, rule.likesGiven, "\u4E2A"));
  }
  if (level === 0) {
    result.push(requirementOf("\u9605\u8BFB\u65F6\u957F", Math.floor(stats.timeReadSeconds / 60), 30, "\u5206\u949F"));
  }
  return result;
}
function requirementFraction(item) {
  if (item.required === null || item.required <= 0) return 1;
  return Math.min(1, item.current / item.required);
}

// linuxdo/connect-parse.ts
var CONNECT_URL = "https://connect.linux.do/";
function decodeEntities(text) {
  return text.replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">").replace(/&#39;/gi, "'").replace(/&quot;/gi, '"');
}
function classNames(tag) {
  const match = tag.match(/\bclass\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
  const value = match?.[1] ?? match?.[2] ?? "";
  return value.toLowerCase().split(/\s+/).filter(Boolean);
}
function styleOf(tag) {
  const match = tag.match(/\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
  return decodeEntities(match?.[1] ?? match?.[2] ?? "");
}
function cssVar(style, name) {
  const match = style.match(new RegExp(`${name.replace("-", "\\-")}\\s*:\\s*([0-9.]+)`));
  if (match === null) return null;
  const value = Number.parseFloat(match[1] ?? "");
  return Number.isFinite(value) ? value : null;
}
function parseConnectHtml(html) {
  if (!html || html.indexOf("tl3-") < 0) return null;
  const metrics = [];
  let mode = null;
  let label = "";
  let collect = null;
  let buffer = "";
  let ringValue = null;
  let barNums = null;
  let barFill = null;
  const flush = () => {
    if (mode === null) return;
    const value = mode === "ring" ? ringValue : barNums !== null && barNums > 0 ? barNums : barFill;
    if (label.length > 0 && value !== null) metrics.push({ label, value });
    label = "";
    collect = null;
    buffer = "";
    ringValue = null;
    barNums = null;
    barFill = null;
  };
  const tokens = html.match(/<[^>]*>|[^<]+/g) ?? [];
  for (const token of tokens) {
    if (!token.startsWith("<")) {
      if (collect !== null) buffer += token;
      continue;
    }
    if (collect !== null) {
      const text = decodeEntities(buffer).replace(/\s+/g, " ").trim();
      if (collect === "label") {
        label = text;
      } else if (text.length > 0) {
        const number = text.replace(/[,，\s]/g, "").match(/-?\d+/);
        const parsed = number ? Number.parseInt(number[0], 10) : Number.NaN;
        if (Number.isFinite(parsed)) barNums = parsed;
      }
      collect = null;
      buffer = "";
    }
    if (token.startsWith("</")) continue;
    const classes = classNames(token);
    if (classes.includes("tl3-ring")) {
      flush();
      mode = "ring";
      continue;
    }
    if (classes.includes("tl3-bar-item")) {
      flush();
      mode = "bar";
      continue;
    }
    if (mode === "ring") {
      if (classes.includes("tl3-ring-label")) {
        collect = "label";
      } else if (classes.includes("tl3-ring-circle")) {
        const value = cssVar(styleOf(token), "--val");
        if (value !== null) ringValue = value;
      }
    } else if (mode === "bar") {
      if (classes.includes("tl3-bar-label")) {
        collect = "label";
      } else if (classes.includes("tl3-bar-nums")) {
        collect = "nums";
      } else if (classes.includes("tl3-bar-fill")) {
        const value = cssVar(styleOf(token), "--val");
        if (value !== null) barFill = value;
      }
    }
  }
  flush();
  if (metrics.length === 0) return null;
  return {
    daysVisited: matchMetric(metrics, ["\u8BBF\u95EE\u5929\u6570", "days visited", "days_visited"]),
    topicsViewed: matchMetric(metrics, ["\u6D4F\u89C8\u8BDD\u9898", "\u6D4F\u89C8\u4E3B\u9898", "topics viewed"]),
    topicsRepliedTo: matchMetric(metrics, ["\u56DE\u590D\u8BDD\u9898", "\u56DE\u590D\u4E3B\u9898", "topics replied"]),
    postsRead: matchMetric(metrics, ["\u5DF2\u8BFB\u5E16\u5B50", "\u6D4F\u89C8\u5E16\u5B50", "posts read"]),
    likesGiven: matchMetric(metrics, ["\u70B9\u8D5E", "\u9001\u8D5E", "likes given"], ["\u83B7", "received"]),
    likesReceived: matchMetric(
      metrics,
      ["\u83B7\u8D5E", "likes received"],
      ["\u5929\u6570", "\u7528\u6237", "\u4EBA\u6570", "days", "users"]
    ),
    timePeriod: parseTimePeriod(html)
  };
}
function matchMetric(metrics, keywords, excludes = []) {
  for (const metric of metrics) {
    const label = metric.label.toLowerCase();
    if (excludes.some((word) => label.includes(word.toLowerCase()))) continue;
    if (keywords.some((word) => label.includes(word.toLowerCase()))) return metric.value;
  }
  return null;
}
function parseTimePeriod(html) {
  const match = html.match(
    /<[^>]*class\s*=\s*(?:"[^"]*card-subtitle[^"]*"|'[^']*card-subtitle[^']*')[^>]*>([^<]*)</i
  );
  const text = match ? decodeEntities(match[1] ?? "").trim() : "";
  const period = text.match(/(\d+)\s*(?:天|days?)/i);
  if (period !== null) {
    const value = Number.parseInt(period[1] ?? "", 10);
    if (Number.isFinite(value) && value > 0) return value;
  }
  return 100;
}

// linuxdo/connect.ts
function mergeTrustStats(stats, connect) {
  if (!connect) return stats;
  const base = stats ?? {
    postsRead: 0,
    topicsEntered: 0,
    timeReadSeconds: 0,
    daysVisited: 0,
    postsReadCount: 0,
    postCount: 0,
    topicCount: 0,
    likesReceived: 0,
    likesGiven: 0
  };
  const daysVisited = connect.daysVisited ?? base.daysVisited;
  const topicsEntered = connect.topicsViewed ?? base.topicsEntered;
  const postsRead = connect.postsRead ?? base.postsRead;
  return {
    ...base,
    daysVisited,
    topicsEntered,
    postsRead,
    postsReadCount: postsRead,
    likesGiven: connect.likesGiven ?? base.likesGiven,
    likesReceived: connect.likesReceived ?? base.likesReceived
  };
}
async function requestConnect() {
  const options = { timeoutMs: 8e3, retry: false };
  if (!enabled()) return ctx.http.get(CONNECT_URL, options);
  if (ctx.http.supportsEch !== true) throw new Error("\u5F53\u524D\u5BBF\u4E3B\u4E0D\u652F\u6301 ECH");
  const response = await ctx.http.get(CONNECT_URL, { ...options, doh: "ech" });
  if (response.dnsMode !== "proxy" && response.dnsMode !== "ech") {
    throw new Error("\u5BBF\u4E3B\u672A\u786E\u8BA4\u89E3\u6790\u65B9\u5F0F");
  }
  return response;
}
async function loadConnectStats() {
  try {
    try {
      await ctx.auth.ensureSession({ origin: CONNECT_URL });
    } catch {
    }
    const response = await requestConnect();
    const body = typeof response.body === "string" ? response.body : "";
    const stats = parseConnectHtml(body);
    if (!response.ok || stats === null) {
      ctx.log.w("LinuxDo", `\u8BFB\u53D6\u4FE1\u4EFB\u7B49\u7EA7\u5468\u671F\u7EDF\u8BA1\u5931\u8D25\uFF1AHTTP ${response.status}`);
      return null;
    }
    return stats;
  } catch (error) {
    ctx.log.w("LinuxDo", `\u8BFB\u53D6\u4FE1\u4EFB\u7B49\u7EA7\u5468\u671F\u7EDF\u8BA1\u5931\u8D25\uFF1A${messageOf(error)}`);
    return null;
  }
}

// linuxdo/profile.ts
var WIDGET_ID = "linuxdo-profile";
var RECENT_LIMIT = 4;
var CACHE_KEY = "profile.my-cache";
function readCache() {
  let raw = null;
  try {
    raw = ctx.storage.get(CACHE_KEY);
  } catch {
    return null;
  }
  if (raw === null) return null;
  const payload = parseJson(raw);
  const me = parseCurrentUser({ current_user: payload?.me });
  if (me === null) return null;
  const object = payload;
  const stats = object?.stats === null || object?.stats === void 0 ? null : object.stats;
  const connect = object?.connect && typeof object.connect === "object" ? object.connect : null;
  const topics = Array.isArray(object?.topics) ? object.topics : [];
  const totals = object?.totals === null || object?.totals === void 0 ? null : object.totals;
  return {
    me,
    trustLevel: numberField(object, "trustLevel", -1),
    stats,
    connect,
    totals,
    topics,
    at: numberField(object, "at", 0)
  };
}
var syncGeneration = 0;
function invalidateInflightSync() {
  syncGeneration += 1;
}
async function loadMe() {
  const generation = syncGeneration;
  let loggedIn = false;
  try {
    const auth = await ctx.auth.ensureSession({ origin: SITE_URL });
    loggedIn = auth.loggedIn;
    if (!loggedIn) {
      ctx.log.i("LinuxDo", `\u6C89\u6D78\u9875\u5C1A\u672A\u767B\u5F55\uFF1A${auth.reason ?? "\u672A\u77E5\u539F\u56E0"}`);
      return "login-required";
    }
    ctx.log.i("LinuxDo", `\u767B\u5F55\u6001\u5DF2\u540C\u6B65\uFF1A${auth.cookieNames.join(",")}`);
  } catch (error) {
    ctx.log.w("LinuxDo", `\u540C\u6B65\u767B\u5F55\u6001\u5931\u8D25\uFF1A${messageOf(error)}`);
    loggedIn = true;
  }
  let me = null;
  try {
    const payload = await fetchSiteJson(`${SITE_URL}/session/current.json`);
    if (payload !== null) me = parseCurrentUser(payload);
  } catch (error) {
    ctx.log.w("LinuxDo", `\u8BFB\u53D6\u5F53\u524D\u7528\u6237\u5931\u8D25\uFF1A${messageOf(error)}`);
    return "error";
  }
  if (me === null) {
    ctx.log.w("LinuxDo", `\u672A\u53D6\u5230\u5F53\u524D\u7528\u6237\uFF08loggedIn=${loggedIn}\uFF09\uFF0CCookie \u53EF\u80FD\u5DF2\u5931\u6548`);
    return loggedIn ? "login-required" : "error";
  }
  if (generation !== syncGeneration) return "error";
  let stats = null;
  let connect = null;
  let topics = [];
  let totals = null;
  let trustLevel = me.trustLevel;
  const encoded = encodeURIComponent(me.username);
  const previous = readCache();
  const sameUser = previous !== null && previous.me.username === me.username;
  const [summaryRes, aboutRes, readRes, connectRes] = await Promise.allSettled([
    fetchSiteJson(`${SITE_URL}/u/${encoded}/summary.json`),
    fetchSiteJson(`${SITE_URL}/about.json`),
    fetchSiteJson(`${SITE_URL}/read.json`),
    loadConnectStats()
  ]);
  if (summaryRes.status === "fulfilled" && summaryRes.value !== null) {
    stats = parseReadStats(summaryRes.value);
    const fromSummary = parseTrustLevel(summaryRes.value);
    if (trustLevel < 0 && fromSummary >= 0) trustLevel = fromSummary;
  } else if (summaryRes.status === "rejected") {
    ctx.log.w("LinuxDo", `\u8BFB\u53D6\u9605\u8BFB\u7EDF\u8BA1\u5931\u8D25\uFF1A${messageOf(summaryRes.reason)}`);
  }
  if (aboutRes.status === "fulfilled" && aboutRes.value !== null) {
    totals = parseSiteTotals(aboutRes.value);
  } else if (aboutRes.status === "rejected") {
    ctx.log.w("LinuxDo", `\u8BFB\u53D6\u7AD9\u70B9\u603B\u91CF\u5931\u8D25\uFF1A${messageOf(aboutRes.reason)}`);
  }
  if (readRes.status === "fulfilled" && readRes.value !== null) {
    topics = parseReadTopics(readRes.value, RECENT_LIMIT);
  } else if (readRes.status === "rejected") {
    ctx.log.w("LinuxDo", `\u8BFB\u53D6\u5DF2\u8BFB\u8BDD\u9898\u5931\u8D25\uFF1A${messageOf(readRes.reason)}`);
  }
  if (connectRes.status === "fulfilled") {
    connect = connectRes.value ?? (sameUser ? previous.connect ?? null : null);
  } else {
    connect = sameUser ? previous.connect ?? null : null;
    ctx.log.w("LinuxDo", `\u8BFB\u53D6\u4FE1\u4EFB\u7B49\u7EA7\u5468\u671F\u7EDF\u8BA1\u5931\u8D25\uFF1A${messageOf(connectRes.reason)}`);
  }
  try {
    ctx.storage.set(
      CACHE_KEY,
      JSON.stringify({ me, trustLevel, stats, connect, totals, topics, at: Date.now() })
    );
  } catch (error) {
    ctx.log.w("LinuxDo", `\u6211\u7684\u8D44\u6599\u7F13\u5B58\u5199\u5165\u5931\u8D25\uFF1A${messageOf(error)}`);
  }
  return "ok";
}
function saveMe(payload) {
  if (payload === null || typeof payload !== "object") return false;
  const object = payload;
  const me = parseCurrentUser({ current_user: object.me });
  if (me === null) return false;
  let trustLevel = parseTrustLevel(object);
  if (trustLevel < 0) trustLevel = numberField(object, "trustLevel", -1);
  if (trustLevel > 4) trustLevel = -1;
  const previous = readCache();
  const sameUser = previous !== null && previous.me.username === me.username;
  const stats = parseReadStats(object) ?? (sameUser ? previous.stats : null);
  const connect = (object.connect && typeof object.connect === "object" ? object.connect : null) ?? (sameUser ? previous.connect ?? null : null);
  const totals = parseSiteTotals(payload) ?? (sameUser ? previous.totals : null);
  const topics = parseReadTopics(object, RECENT_LIMIT);
  const at = numberField(object, "at", 0) || Date.now();
  const snapshot = { me, trustLevel, stats, connect, totals, topics, at };
  try {
    ctx.storage.set(CACHE_KEY, JSON.stringify(snapshot));
  } catch (error) {
    ctx.log.w("LinuxDo", `\u9875\u9762\u6570\u636E\u843D\u76D8\u5931\u8D25\uFF1A${messageOf(error)}`);
    return false;
  }
  ctx.log.i("LinuxDo", `\u9875\u9762\u6570\u636E\u5DF2\u5199\u5165\u7F13\u5B58\uFF1A@${me.username} L${trustLevel}`);
  return true;
}
async function fetchSiteJson(url) {
  try {
    return await ctx.surface.json({ url });
  } catch {
    ctx.log.w("LinuxDo", "\u6C89\u6D78\u9875\u53D6\u6570\u5931\u8D25\uFF0C\u56DE\u9000\u5361\u7247 HTTP");
  }
  try {
    const res = await cardGet(url);
    if (res.ok) return res.json ?? parseJson(res.body);
    ctx.log.w("LinuxDo", `\u8D44\u6599\u5361 HTTP ${res.status}`);
  } catch {
    ctx.log.w("LinuxDo", "\u8D44\u6599\u5361 HTTP \u8BF7\u6C42\u5931\u8D25");
  }
  return null;
}
function formatCount(value) {
  if (value < 1e4) return String(value);
  return `${(value / 1e4).toFixed(1)}\u4E07`;
}
function durationText(seconds) {
  if (seconds <= 0) return "0 \u5206\u949F";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} \u5206\u949F`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours} \u5C0F\u65F6` : `${hours} \u5C0F\u65F6 ${rest} \u5206`;
}
function dateText(ms) {
  if (ms <= 0) return "";
  const pad = (value) => value < 10 ? `0${value}` : String(value);
  const date = new Date(ms);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}
function identOf(me) {
  const parts = [`@${me.username}`];
  if (me.unreadNotifications > 0) parts.push(`${me.unreadNotifications} \u6761\u672A\u8BFB`);
  const item = {
    id: "me",
    title: me.name.length > 0 ? me.name : `@${me.username}`,
    subtitle: parts.join(" \xB7 "),
    thumbnailUri: me.avatar
  };
  return { type: "feed", feedItems: [item] };
}
function statsOf(stats) {
  return {
    type: "row",
    spacing: "compact",
    children: [
      { type: "statusCard", label: "\u8BFB\u8FC7\u5E16\u5B50", value: formatCount(stats.postsRead) },
      { type: "statusCard", label: "\u8FDB\u8FC7\u8BDD\u9898", value: formatCount(stats.topicsEntered) },
      { type: "statusCard", label: "\u9605\u8BFB\u65F6\u957F", value: durationText(stats.timeReadSeconds) },
      { type: "statusCard", label: "\u8BBF\u95EE\u5929\u6570", value: `${stats.daysVisited} \u5929` }
    ]
  };
}
function trustLabelOf(level) {
  return level >= 0 ? `L${level}` : "\u2014";
}
function requirementNode(item) {
  const done = item.required !== null && item.current >= item.required;
  const valueText = item.required === null ? `${item.current} ${item.unit}` : `${Math.min(item.current, item.required)}/${item.required} ${item.unit}`;
  return {
    type: "progress",
    fraction: requirementFraction(item),
    label: item.label,
    valueText,
    tone: done ? "ok" : "neutral"
  };
}
function summaryOf(items) {
  let done = 0;
  for (const item of items) {
    if (item.required !== null && item.current >= item.required) done += 1;
  }
  return `${done}/${items.length} \u9879\u8FBE\u6210`;
}
function trustNodes(snapshot) {
  const level = snapshot.trustLevel;
  if (level < 0) {
    return [{ type: "text", body: "\u4FE1\u4EFB\u7B49\u7EA7\u672A\u77E5\uFF1A\u8FDB\u5165\u6C89\u6D78\u9875\u767B\u5F55\uFF0C\u6D4F\u89C8\u65F6\u4F1A\u81EA\u52A8\u540C\u6B65\u7EDF\u8BA1", emphasis: "caption", card: false }];
  }
  if (level >= 3) {
    return [{ type: "text", body: "Lv3 \u53CA\u4EE5\u4E0A\u7531\u7AD9\u70B9\u7BA1\u7406\u5458\u4F9D\u636E\u793E\u533A\u8D21\u732E\u6388\u4E88\uFF0C\u6CA1\u6709\u56FA\u5B9A\u95E8\u69DB", emphasis: "caption", card: false }];
  }
  const trustStats = mergeTrustStats(snapshot.stats, snapshot.connect);
  const requirements = trustRequirementsOf(level, trustStats, snapshot.totals);
  if (requirements.length === 0) {
    return [{ type: "text", body: `\u5347\u7EA7\u81F3 Lv${level + 1} \u7684\u8FDB\u5EA6\u6682\u4E0D\u53EF\u7528`, emphasis: "caption", card: false }];
  }
  const source = snapshot.connect ? `\u8FD1 ${snapshot.connect.timePeriod} \u5929\u5468\u671F\uFF0C\u95E8\u69DB\u6309\u7AD9\u70B9\u9ED8\u8BA4\u4F30\u7B97` : "\u95E8\u69DB\u6309\u7AD9\u70B9\u9ED8\u8BA4\u4F30\u7B97";
  const nodes = [
    {
      type: "collapsible",
      title: `\u5347\u7EA7\u81F3 Lv${level + 1}\uFF08\u5F53\u524D Lv${level}\uFF0C${source}\uFF09`,
      summary: summaryOf(requirements),
      collapsed: false,
      children: requirements.map(requirementNode)
    }
  ];
  for (let next = level + 1; next < 3; next += 1) {
    const items = trustRequirementsOf(next, trustStats, snapshot.totals);
    if (items.length === 0) continue;
    nodes.push({
      type: "collapsible",
      title: `\u5347\u7EA7\u81F3 Lv${next + 1}`,
      summary: summaryOf(items),
      collapsed: true,
      children: items.map(requirementNode)
    });
  }
  return nodes;
}
function extraOf(me, snapshot) {
  const rows = [];
  rows.push({ key: "\u4FE1\u4EFB\u7B49\u7EA7", value: trustLabelOf(snapshot.trustLevel) });
  const stats = snapshot.stats;
  if (stats !== null) {
    rows.push({ key: "\u53D1\u5E16 / \u56DE\u590D", value: `${stats.topicCount} / ${stats.postCount}` });
    rows.push({ key: "\u83B7\u8D5E / \u70B9\u8D5E", value: `${stats.likesReceived} / ${stats.likesGiven}` });
  }
  const at = dateText(snapshot.at);
  if (at.length > 0) rows.push({ key: "\u7EDF\u8BA1\u65F6\u95F4", value: at });
  return rows;
}
function recentOf(topics) {
  const items = topics.map((topic) => ({
    id: String(topic.id),
    title: topic.title,
    subtitle: `${topic.replies} \u56DE\u590D`,
    timestamp: topic.lastReadAt > 0 ? topic.lastReadAt : void 0,
    launchRoute: `/t/${topic.id}`
  }));
  return { type: "feed", feedItems: items, emptyHint: "\u8FD8\u6CA1\u6709\u5DF2\u8BFB\u8BB0\u5F55\uFF0C\u53BB\u6C89\u6D78\u9875\u901B\u901B" };
}
function actionsOf(username) {
  return {
    type: "row",
    spacing: "compact",
    children: [
      { type: "button", label: "\u6211\u7684\u4E3B\u9875", launch: "surface", launchRoute: `/u/${username}` }
    ]
  };
}
function loginNodes() {
  return [
    {
      type: "text",
      body: "\u8FDB\u5165\u6C89\u6D78\u9875\u767B\u5F55\u4E00\u6B21\u5373\u53EF\uFF1A\u6D4F\u89C8\u65F6\u9875\u9762\u4F1A\u81EA\u5DF1\u628A\u7EDF\u8BA1\u5199\u8FDB\u7F13\u5B58\uFF0C\u8FD9\u5F20\u5361\u7247\u76F4\u63A5\u8BFB\u53D6\u3002",
      emphasis: "caption",
      card: false
    },
    {
      type: "row",
      spacing: "compact",
      children: [
        { type: "button", label: "\u53BB\u767B\u5F55", launch: "surface", primary: true, launchRoute: "/" }
      ]
    }
  ];
}
function profileCard() {
  const cache = readCache();
  let children;
  if (cache !== null) {
    children = [
      identOf(cache.me),
      ...cache.stats !== null ? [statsOf(cache.stats)] : [],
      { type: "keyValue", entries: extraOf(cache.me, cache) },
      ...trustNodes(cache),
      recentOf(cache.topics),
      actionsOf(cache.me.username)
    ];
  } else {
    children = loginNodes();
  }
  return {
    type: "column",
    card: true,
    title: "\u6211\u7684",
    spacing: "compact",
    widget: { id: WIDGET_ID, title: "\u6211\u7684", size: "large" },
    children
  };
}

// linuxdo/main.ts
var PAGE_SIZE = 8;
var ACTION_OPEN = "open";
var ACTION_TAB = "tab";
var ACTION_REFRESH = "refresh";
var ACTION_PROFILE_SYNC = "profile-sync";
var ACTION_SURFACE_LIFECYCLE = "surface-lifecycle";
var SURFACE_LIFECYCLE_EVENTS = /* @__PURE__ */ new Set(["loaded", "minimized", "closing"]);
var TAB_KEY = "view.tab";
var TOPIC_KEY_PREFIX = "cache.topics.";
var ACTIONS = [
  { id: ACTION_OPEN, name: "\u67E5\u770B\u8BDD\u9898" },
  { id: ACTION_TAB, name: "\u5207\u6362\u5217\u8868" },
  { id: TOGGLE, name: "\u5207\u6362\u5361\u7247\u52A0\u5BC6\u89E3\u6790" },
  { id: ACTION_REFRESH, name: "\u5237\u65B0" }
];
function listUrl(tab) {
  return tab === "top" ? "https://linux.do/top.json?period=weekly" : "https://linux.do/latest.json";
}
function readCache2(tab) {
  try {
    const raw = ctx.storage.get(TOPIC_KEY_PREFIX + tab);
    if (raw === null) return null;
    const payload = parseJson(raw);
    return Array.isArray(payload) ? payload : null;
  } catch {
    return null;
  }
}
async function loadTopics(tab) {
  try {
    const res = await cardGet(listUrl(tab));
    const route = res.dnsMode === "ech" ? " \xB7 ECH" : res.dnsMode === "proxy" ? " \xB7 \u4EE3\u7406" : "";
    if (!res.ok) return `HTTP ${res.status}${route}`;
    const topics = parseTopics(res.json ?? parseJson(res.body), PAGE_SIZE);
    if (!topics.length) return `\u672A\u53D6\u5F97\u8BDD\u9898${route}`;
    try {
      ctx.storage.set(TOPIC_KEY_PREFIX + tab, JSON.stringify(topics));
    } catch {
      return "\u7F13\u5B58\u5199\u5165\u5931\u8D25";
    }
    return `\u5DF2\u66F4\u65B0${route}`;
  } catch {
    const kind = ctx.http.lastError?.();
    return kind === "dns" ? "\u89E3\u6790\u5931\u8D25" : kind === "timeout" ? "\u8D85\u65F6" : kind === "tls" ? "TLS \u5931\u8D25" : "\u8BF7\u6C42\u5931\u8D25";
  }
}
function feedOf(topics) {
  const items = topics.map((topic) => {
    const parts = [];
    if (topic.author.length > 0) parts.push(topic.author);
    parts.push(`${topic.replies} \u56DE\u590D`);
    return {
      id: String(topic.id),
      title: topic.title,
      subtitle: parts.join(" \xB7 "),
      timestamp: topic.createdAt > 0 ? topic.createdAt : void 0,
      actionId: ACTION_OPEN,
      payload: String(topic.id),
      // 宿主把它透传给 webPage({ route })，拼地址仍由插件负责
      launchRoute: `/t/${topic.id}`
    };
  });
  return { type: "feed", feedItems: items, emptyHint: "\u6682\u65E0\u8BDD\u9898\uFF0C\u4E0B\u62C9\u5237\u65B0\u6216\u8FDB\u5165\u6C89\u6D78\u9875\u67E5\u770B" };
}
function tabsOf(latest, top) {
  const children = [
    { type: "column", title: "\u6700\u65B0", card: false, children: [feedOf(latest ?? [])] },
    { type: "column", title: "\u70ED\u95E8", card: false, children: [feedOf(top ?? [])] }
  ];
  return { type: "tabs", children };
}
function buildRoot(status) {
  const latest = readCache2("latest");
  const top = readCache2("top");
  return {
    type: "column",
    spacing: "normal",
    children: [
      {
        type: "row",
        children: [
          // launch:'surface' 由宿主直接开沉浸页，不回调 onAction
          { type: "button", label: "\u8FDB\u5165 LINUX DO", launch: "surface", primary: true },
          { type: "button", label: "\u5237\u65B0", actionId: ACTION_REFRESH }
        ]
      },
      // 资料卡自带 widget 标记，可直接加到主界面页签
      profileCard(),
      {
        type: "column",
        card: true,
        title: "\u793E\u533A\u8BDD\u9898",
        // 带 widget 的卡片可直接加到主界面页签，与详情页共用同一棵子树
        widget: { id: "linuxdo-topics", title: "\u793E\u533A\u8BDD\u9898", size: "large" },
        children: [tabsOf(latest, top), {
          type: "text",
          emphasis: "caption",
          card: false,
          body: status ? ["\u6700\u65B0", "\u70ED\u95E8"].map((name, i) => {
            const cached = i === 0 ? latest : top;
            const hint = !status[i].startsWith("\u5DF2\u66F4\u65B0") && cached?.length ? "\uFF08\u7F13\u5B58\uFF09" : "";
            return `${name} ${status[i]}${hint}`;
          }).join(" / ") : latest || top ? "\u663E\u793A\u4E0A\u6B21\u7F13\u5B58\uFF0C\u70B9\u5237\u65B0\u83B7\u53D6\u6700\u65B0\u6570\u636E" : "\u70B9\u5237\u65B0\u52A0\u8F7D\u8BDD\u9898"
        }]
      },
      networkPanel()
    ]
  };
}
function detailUi() {
  return buildRoot();
}
async function onAction(actionId, value) {
  if (actionId === TOGGLE) {
    const error = toggle();
    return error ? { type: "showMessage", text: error } : { type: "refreshUi", root: buildRoot() };
  }
  if (actionId === ACTION_REFRESH) {
    const status = await Promise.all([loadTopics("latest"), loadTopics("top")]);
    return { type: "refreshUi", root: buildRoot(status) };
  }
  if (actionId === ACTION_SURFACE_LIFECYCLE) {
    const event = value ?? "";
    if (SURFACE_LIFECYCLE_EVENTS.has(event)) {
      if (event === "closing") invalidateInflightSync();
      await loadMe();
    }
    return { type: "noop" };
  }
  if (actionId === ACTION_PROFILE_SYNC) {
    saveMe(value === void 0 ? null : parseJson(value));
    return { type: "noop" };
  }
  if (actionId === ACTION_TAB) {
    const next = value === "top" ? "top" : "latest";
    try {
      ctx.storage.set(TAB_KEY, next);
    } catch (error) {
      ctx.log.w("LinuxDo", `\u5217\u8868\u9009\u62E9\u843D\u76D8\u5931\u8D25\uFF1A${messageOf(error)}`);
    }
    if (readCache2(next) === null) await loadTopics(next);
    return { type: "refreshUi", root: buildRoot() };
  }
  if (actionId === ACTION_OPEN) {
    return { type: "showMessage", text: "\u5F53\u524D\u7248\u672C\u5BBF\u4E3B\u4E0D\u652F\u6301\u76F4\u63A5\u6253\u5F00\u8BDD\u9898\uFF0C\u8BF7\u8FDB\u5165\u6C89\u6D78\u9875\u6D4F\u89C8" };
  }
  return { type: "noop" };
}
async function webPage(options) {
  const route = typeof options.route === "string" ? options.route : "";
  if (route.charAt(0) === "/" && route.indexOf("//") < 0) {
    return { external: `${SITE_URL}${route}` };
  }
  return { external: SITE_URL };
}
function fetch(_date) {
  return { status: "empty", reason: "LINUX DO \u4E3A\u6D4F\u89C8\u578B\u63D2\u4EF6\uFF0C\u4E0D\u91C7\u96C6\u6307\u6807" };
}
function health() {
  return { status: "healthy" };
}
export {
  ACTIONS,
  detailUi,
  fetch,
  health,
  onAction,
  webPage
};
