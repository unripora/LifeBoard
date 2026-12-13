// nte/util.ts
function utf8Bytes(str2) {
  const out = [];
  for (let i = 0; i < str2.length; i++) {
    let code = str2.charCodeAt(i);
    if (code >= 55296 && code <= 56319 && i + 1 < str2.length) {
      const low = str2.charCodeAt(i + 1);
      if (low >= 56320 && low <= 57343) {
        code = 65536 + (code - 55296 << 10) + (low - 56320);
        i++;
      }
    }
    if (code < 128) {
      out.push(code);
    } else if (code < 2048) {
      out.push(192 | code >> 6, 128 | code & 63);
    } else if (code < 65536) {
      out.push(224 | code >> 12, 128 | code >> 6 & 63, 128 | code & 63);
    } else {
      out.push(
        240 | code >> 18,
        128 | code >> 12 & 63,
        128 | code >> 6 & 63,
        128 | code & 63
      );
    }
  }
  return out;
}
function md5Hex(str2) {
  return ctx.crypto.md5Hex(utf8Bytes(str2)).toLowerCase();
}
function base64(bytes) {
  return ctx.codec.base64Encode(bytes);
}
function maskPhone(phone) {
  const digits2 = String(phone || "").replace(/\D/g, "");
  if (digits2.length < 7) return digits2 ? digits2.slice(0, 3) + "****" : "";
  return digits2.slice(0, 3) + "****" + digits2.slice(-4);
}
function todayString() {
  const d = /* @__PURE__ */ new Date();
  const m = d.getMonth() + 1;
  const day = d.getDate();
  return d.getFullYear() + "-" + (m < 10 ? "0" + m : "" + m) + "-" + (day < 10 ? "0" + day : "" + day);
}
function clockOf(ms) {
  if (!ms) return "";
  const d = new Date(ms);
  const h = d.getHours();
  const min = d.getMinutes();
  return (h < 10 ? "0" + h : "" + h) + ":" + (min < 10 ? "0" + min : "" + min);
}
function num(value, fallback = 0) {
  if (typeof value === "number" && isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    if (isFinite(n)) return n;
  }
  return fallback;
}
function str(value) {
  if (typeof value === "string") return value;
  if (typeof value === "number" && isFinite(value)) return String(value);
  return "";
}

// nte/aes.ts
var SBOX = [
  99,
  124,
  119,
  123,
  242,
  107,
  111,
  197,
  48,
  1,
  103,
  43,
  254,
  215,
  171,
  118,
  202,
  130,
  201,
  125,
  250,
  89,
  71,
  240,
  173,
  212,
  162,
  175,
  156,
  164,
  114,
  192,
  183,
  253,
  147,
  38,
  54,
  63,
  247,
  204,
  52,
  165,
  229,
  241,
  113,
  216,
  49,
  21,
  4,
  199,
  35,
  195,
  24,
  150,
  5,
  154,
  7,
  18,
  128,
  226,
  235,
  39,
  178,
  117,
  9,
  131,
  44,
  26,
  27,
  110,
  90,
  160,
  82,
  59,
  214,
  179,
  41,
  227,
  47,
  132,
  83,
  209,
  0,
  237,
  32,
  252,
  177,
  91,
  106,
  203,
  190,
  57,
  74,
  76,
  88,
  207,
  208,
  239,
  170,
  251,
  67,
  77,
  51,
  133,
  69,
  249,
  2,
  127,
  80,
  60,
  159,
  168,
  81,
  163,
  64,
  143,
  146,
  157,
  56,
  245,
  188,
  182,
  218,
  33,
  16,
  255,
  243,
  210,
  205,
  12,
  19,
  236,
  95,
  151,
  68,
  23,
  196,
  167,
  126,
  61,
  100,
  93,
  25,
  115,
  96,
  129,
  79,
  220,
  34,
  42,
  144,
  136,
  70,
  238,
  184,
  20,
  222,
  94,
  11,
  219,
  224,
  50,
  58,
  10,
  73,
  6,
  36,
  92,
  194,
  211,
  172,
  98,
  145,
  149,
  228,
  121,
  231,
  200,
  55,
  109,
  141,
  213,
  78,
  169,
  108,
  86,
  244,
  234,
  101,
  122,
  174,
  8,
  186,
  120,
  37,
  46,
  28,
  166,
  180,
  198,
  232,
  221,
  116,
  31,
  75,
  189,
  139,
  138,
  112,
  62,
  181,
  102,
  72,
  3,
  246,
  14,
  97,
  53,
  87,
  185,
  134,
  193,
  29,
  158,
  225,
  248,
  152,
  17,
  105,
  217,
  142,
  148,
  155,
  30,
  135,
  233,
  206,
  85,
  40,
  223,
  140,
  161,
  137,
  13,
  191,
  230,
  66,
  104,
  65,
  153,
  45,
  15,
  176,
  84,
  187,
  22
];
function gfMul(a, b) {
  let p = 0;
  let x = a & 255;
  let y = b;
  for (let i = 0; i < 8; i++) {
    if (y & 1) p ^= x;
    const hi = x & 128;
    x = x << 1 & 255;
    if (hi) x ^= 27;
    y >>= 1;
  }
  return p & 255;
}
function expandKey(key) {
  const words = [];
  for (let i = 0; i < 4; i++) {
    words.push([key[i * 4], key[i * 4 + 1], key[i * 4 + 2], key[i * 4 + 3]]);
  }
  let rcon = 1;
  for (let i = 4; i < 44; i++) {
    let t = words[i - 1].slice();
    if (i % 4 === 0) {
      t = [t[1], t[2], t[3], t[0]];
      t = [SBOX[t[0]], SBOX[t[1]], SBOX[t[2]], SBOX[t[3]]];
      t[0] ^= rcon;
      rcon = gfMul(rcon, 2);
    }
    const prev = words[i - 4];
    words.push([prev[0] ^ t[0], prev[1] ^ t[1], prev[2] ^ t[2], prev[3] ^ t[3]]);
  }
  const roundKeys = [];
  for (let r = 0; r < 11; r++) {
    const rk = [];
    for (let w = 0; w < 4; w++) {
      const word = words[r * 4 + w];
      rk.push(word[0], word[1], word[2], word[3]);
    }
    roundKeys.push(rk);
  }
  return roundKeys;
}
function encryptBlock(block, roundKeys) {
  let s = block.slice();
  const rk0 = roundKeys[0];
  for (let i = 0; i < 16; i++) s[i] ^= rk0[i];
  for (let rnd = 1; rnd <= 10; rnd++) {
    for (let i = 0; i < 16; i++) s[i] = SBOX[s[i]];
    const t = new Array(16);
    for (let c = 0; c < 4; c++) {
      for (let r = 0; r < 4; r++) {
        t[c * 4 + r] = s[(c + r) % 4 * 4 + r];
      }
    }
    s = t;
    if (rnd !== 10) {
      for (let c = 0; c < 4; c++) {
        const a0 = s[c * 4];
        const a1 = s[c * 4 + 1];
        const a2 = s[c * 4 + 2];
        const a3 = s[c * 4 + 3];
        s[c * 4] = gfMul(a0, 2) ^ gfMul(a1, 3) ^ a2 ^ a3;
        s[c * 4 + 1] = a0 ^ gfMul(a1, 2) ^ gfMul(a2, 3) ^ a3;
        s[c * 4 + 2] = a0 ^ a1 ^ gfMul(a2, 2) ^ gfMul(a3, 3);
        s[c * 4 + 3] = gfMul(a0, 3) ^ a1 ^ a2 ^ gfMul(a3, 2);
      }
    }
    const rk = roundKeys[rnd];
    for (let i = 0; i < 16; i++) s[i] ^= rk[i];
  }
  return s;
}
function aesEcbBase64(text, secret) {
  const keyStr = secret.slice(-16);
  const key = utf8Bytes(keyStr);
  if (key.length !== 16) {
    throw new Error("AES key \u957F\u5EA6\u5F02\u5E38\uFF1Asecret \u4E0D\u8DB3 16 \u5B57\u8282");
  }
  const data = utf8Bytes(text);
  const pad = 16 - data.length % 16;
  for (let i = 0; i < pad; i++) data.push(pad);
  const roundKeys = expandKey(key);
  const out = [];
  for (let off = 0; off < data.length; off += 16) {
    const block = encryptBlock(data.slice(off, off + 16), roundKeys);
    for (let i = 0; i < 16; i++) out.push(block[i]);
  }
  return base64(out);
}

// nte/api.ts
var BBS = "https://bbs-api.tajiduo.com";
var LAOHU = "https://user.laohu.com";
var CFG = {
  gameId: "1289",
  appVersion: "1.2.8",
  appIdLaohu: "10550",
  appIdUserCenter: "10551",
  secret: "89155cc4e8634ec5b1b6364013b23e3e",
  cloudSecret: "f1b7f11fc3774f898e387368cce4da04",
  dsSecret: "pUds3dfMkl",
  userAgent: "okhttp/4.12.0",
  deviceModel: "LGE-AN10",
  sdkVersion: "4.129.0",
  deviceSys: "12",
  bid: "com.pwrd.htassistant",
  channelId: "1",
  areaCodeId: "1"
};
var EP = {
  sendCaptcha: "/m/newApi/sendPhoneCaptchaWithOutLogin",
  checkCaptcha: "/m/newApi/checkPhoneCaptchaWithOutLogin",
  smsLogin: "/openApi/sms/new/login",
  ucLoginV2: "/usercenter/api/loginV2",
  getGameRoles: "/usercenter/api/v2/getGameRoles",
  roleHome: "/apihub/awapi/yh/roleHome",
  signState: "/apihub/awapi/signin/state",
  signRewards: "/apihub/awapi/sign/rewards",
  signRewardRecords: "/apihub/awapi/sign/reward_records",
  signGame: "/apihub/awapi/sign",
  resignInfo: "/apihub/awapi/resign_info",
  autoBindRole: "/usercenter/api/autoBindGameRole"
};
function apiError(kind, message, status) {
  return { isApiError: true, kind, message, status };
}
function asApiError(e) {
  if (e && typeof e === "object" && e.isApiError === true) return e;
  return null;
}
function obj(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}
function list(value) {
  return Array.isArray(value) ? value : [];
}
function nowSec() {
  return String(Math.floor(Date.now() / 1e3));
}
var randomCounter = 0;
function randomText(length) {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  let out = "";
  for (let i = 0; i < length; i++) {
    out += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  randomCounter = (randomCounter + 1) % 97;
  return out;
}
function query(params) {
  const parts = [];
  for (const key of Object.keys(params)) {
    parts.push(encodeURIComponent(key) + "=" + encodeURIComponent(params[key]));
  }
  return parts.length ? "?" + parts.join("&") : "";
}
function makeDs(appVersion) {
  const ts = nowSec();
  const nonce = randomText(8);
  const digest = md5Hex(ts + nonce + appVersion + CFG.dsSecret);
  return ts + "," + nonce + "," + digest;
}
function signParams(params) {
  const keys = Object.keys(params).sort();
  let joined = "";
  for (const key of keys) joined += params[key];
  return md5Hex(joined + CFG.secret);
}
function baseHeaders() {
  return {
    platform: "android",
    Accept: "application/json, text/plain, */*"
  };
}
function formHeaders(headers) {
  const out = {};
  for (const key of Object.keys(headers)) out[key] = headers[key];
  out["Content-Type"] = FORM_CONTENT_TYPE;
  return out;
}
function authHeaders(creds) {
  return {
    ...baseHeaders(),
    authorization: creds.token,
    uid: creds.uid,
    deviceid: creds.device,
    appversion: CFG.appVersion,
    "debug-uid": "3",
    ds: makeDs(CFG.appVersion)
  };
}
var FORM_CONTENT_TYPE = "application/x-www-form-urlencoded";
function missingFormParams(res) {
  const payload = res && typeof res.json === "object" && res.json ? res.json : null;
  const msg = (payload ? str(payload.message) || str(payload.msg) : "") || "";
  if (msg.indexOf("\u7F3A\u5C11\u53C2\u6570") >= 0) return true;
  const text = typeof res?.body === "string" ? res.body : "";
  return text.indexOf("\u7F3A\u5C11\u53C2\u6570") >= 0;
}
async function send(method, url, opts) {
  const target = opts.params ? url + query(opts.params) : url;
  const headers = opts.headers || {};
  let res;
  try {
    if (method === "GET") {
      res = await ctx.http.get(target, { headers, userAgent: CFG.userAgent, timeoutMs: 2e4 });
    } else {
      const form = opts.form || {};
      res = await ctx.http.postForm(target, form, {
        headers: formHeaders(headers),
        contentType: FORM_CONTENT_TYPE,
        userAgent: CFG.userAgent,
        timeoutMs: 2e4
      });
      if (missingFormParams(res)) {
        ctx.log.w("http", "\u8868\u5355\u58F0\u660E\u672A\u88AB\u5BBF\u4E3B\u751F\u6548\uFF0C\u6539\u7528\u663E\u5F0F form \u4E32\u91CD\u53D1\uFF1A" + target.split("?")[0]);
        res = await ctx.http.post(target, ctx.http.form(form), {
          headers: formHeaders(headers),
          contentType: FORM_CONTENT_TYPE,
          userAgent: CFG.userAgent,
          timeoutMs: 2e4,
          retry: false
        });
      }
    }
  } catch (e) {
    const kind = ctx.http.lastError() || "other";
    const label = kind === "timeout" ? "\u8BF7\u6C42\u8D85\u65F6" : kind === "dns" ? "\u57DF\u540D\u89E3\u6790\u5931\u8D25" : kind === "tls" ? "TLS \u63E1\u624B\u5931\u8D25" : kind === "connect" ? "\u7F51\u7EDC\u4E0D\u53EF\u7528" : "\u7F51\u7EDC\u8BF7\u6C42\u5931\u8D25";
    throw apiError("network", label + "\uFF08" + kind + "\uFF09");
  }
  let payload = null;
  if (res.json && typeof res.json === "object") payload = res.json;
  return { status: res.status, payload, text: (res.body || "").slice(0, 200) };
}
var PROTOCOL_KEYWORDS = ["invalid request", "\u7B7E\u540D\u9519\u8BEF", "\u7B7E\u540D\u6821\u9A8C", "\u7248\u672C\u8FC7\u4F4E", "\u8BF7\u5347\u7EA7"];
var ALREADY_KEYWORDS = ["\u5DF2\u7B7E\u5230", "\u7B7E\u5230\u8FC7", "\u91CD\u590D\u7B7E\u5230"];
var CODE_REJECTED_KEYWORDS = ["\u9A8C\u8BC1\u7801", "captcha", "Captcha"];
function classify(res) {
  const { status, payload, text } = res;
  if (status === 401 || status === 402) {
    throw apiError("auth", "\u767B\u5F55\u5DF2\u5931\u6548\uFF1A\u540C\u4E00\u8D26\u53F7\u5728\u5B98\u65B9 App \u767B\u5F55\u4F1A\u9876\u6389\u8FD9\u91CC\u7684\u51ED\u8BC1\uFF0C\u9700\u8981\u91CD\u65B0\u77ED\u4FE1\u767B\u5F55", status);
  }
  if (status >= 400) {
    throw apiError("api", "HTTP " + status, status);
  }
  if (!payload) {
    throw apiError("api", "\u54CD\u5E94\u4E0D\u662F JSON\uFF1A" + text.slice(0, 80), status);
  }
  const msg = str(payload.msg) || str(payload.message) || text;
  const lower = msg.toLowerCase();
  for (const key of PROTOCOL_KEYWORDS) {
    if (lower.indexOf(key.toLowerCase()) >= 0) {
      throw apiError("protocol", "\u7591\u4F3C\u534F\u8BAE\u6539\u7248\uFF1A" + msg.slice(0, 80), status);
    }
  }
  const code = payload.code;
  if (payload.ok === true || code === 0 || code === "0") return payload;
  throw apiError("api", msg.slice(0, 120) || "\u63A5\u53E3\u8FD4\u56DE\u5931\u8D25", status);
}
async function call(method, url, opts) {
  return classify(await send(method, url, opts));
}
function smsCommon(phone, device) {
  return {
    deviceType: CFG.deviceModel,
    deviceId: device,
    deviceName: CFG.deviceModel,
    versionCode: "1",
    appId: CFG.appIdLaohu,
    deviceSys: CFG.deviceSys,
    cellphone: phone,
    deviceModel: CFG.deviceModel,
    sdkVersion: CFG.sdkVersion,
    bid: CFG.bid,
    channelId: CFG.channelId
  };
}
async function sendCaptcha(phone, device) {
  const params = {
    ...smsCommon(phone, device),
    type: "16",
    t: nowSec(),
    areaCodeId: CFG.areaCodeId
  };
  params.sign = signParams(params);
  await call("POST", LAOHU + EP.sendCaptcha, { form: params });
}
function loginParams(phone, code, device, mode) {
  const secret = mode === "cloud" ? CFG.cloudSecret : CFG.secret;
  const plaintext = mode === "plain";
  const params = {
    deviceType: CFG.deviceModel,
    idfa: "",
    sign: "",
    adm: "",
    type: "16",
    deviceId: device,
    version: "1",
    deviceName: CFG.deviceModel,
    mac: "",
    t: String(Date.now()),
    areaCodeId: CFG.areaCodeId,
    captcha: aesEcbBase64(code, secret),
    appId: CFG.appIdLaohu,
    deviceSys: CFG.deviceSys,
    cellphone: plaintext ? phone : aesEcbBase64(phone, secret),
    deviceModel: CFG.deviceModel,
    sdkVersion: CFG.sdkVersion,
    bid: CFG.bid,
    channelId: CFG.channelId
  };
  if (mode === "notype") delete params.type;
  params.sign = signParams(params);
  return params;
}
async function smsLogin(phone, code, device) {
  const modes = [
    { mode: "v1", label: "V1" },
    { mode: "plain", label: "V2-\u660E\u6587\u624B\u673A\u53F7" },
    { mode: "cloud", label: "V3-\u4E91SDK\u5BC6\u94A5" },
    { mode: "notype", label: "V4-\u65E0type" }
  ];
  const reasons = [];
  for (const item of modes) {
    const res = await send("POST", LAOHU + EP.smsLogin, { form: loginParams(phone, code, device, item.mode) });
    const payload = res.payload || {};
    const result = obj(payload.result);
    const token = result ? str(result.token) : "";
    const userId = result ? result.userId : null;
    if (token && userId != null && String(userId) !== "") {
      return { token, userId: String(userId), variant: item.label };
    }
    const reason = str(payload.msg) || str(payload.message) || res.text.slice(0, 60) || String(res.status);
    reasons.push(item.label + "\uFF1A" + reason);
    if (CODE_REJECTED_KEYWORDS.some((k) => reason.indexOf(k) >= 0)) break;
  }
  throw apiError("api", "\u77ED\u4FE1\u767B\u5F55\u672A\u6210\u529F\uFF08" + reasons.join("\uFF1B") + "\uFF09");
}
async function ucLogin(tigerToken, tigerUserId, device) {
  const headers = {
    ...baseHeaders(),
    deviceId: device,
    Authorization: "",
    appVersion: CFG.appVersion,
    uid: "0",
    "debug-uid": "3",
    ds: makeDs(CFG.appVersion)
  };
  const payload = await call("POST", BBS + EP.ucLoginV2, {
    form: { token: tigerToken, userIdentity: tigerUserId, appId: CFG.appIdUserCenter },
    headers
  });
  const data = obj(payload.data);
  const accessToken = data ? str(data.accessToken) : "";
  if (!accessToken) throw apiError("api", "\u7528\u6237\u4E2D\u5FC3\u672A\u8FD4\u56DE accessToken");
  const uid = (data ? str(data.uid) || str(data.userId) : "") || tigerUserId;
  if (!uid) throw apiError("api", "\u7528\u6237\u4E2D\u5FC3\u672A\u8FD4\u56DE uid\uFF0C\u65E0\u6CD5\u7EE7\u7EED\uFF08\u54CD\u5E94\u91CC\u6CA1\u6709 uid/userId\uFF09");
  return {
    accessToken,
    refreshToken: data ? str(data.refreshToken) : "",
    uid
  };
}
async function getGameRoles(creds) {
  const payload = await call("GET", BBS + EP.getGameRoles, {
    params: { gameId: CFG.gameId },
    headers: authHeaders(creds)
  });
  const data = payload.data;
  const roles = Array.isArray(data) ? data : obj(data) && Array.isArray(obj(data).roles) ? obj(data).roles : [];
  const out = [];
  for (const raw of roles) {
    const item = obj(raw);
    if (!item) continue;
    if (str(item.gameId) && str(item.gameId) !== CFG.gameId) continue;
    const roleId = str(item.roleId);
    if (!roleId) continue;
    out.push({ roleId, roleName: str(item.roleName), serverId: str(item.serverId) });
  }
  return out;
}
function cityMaxByLevel(level) {
  if (level >= 23) return 700;
  if (level >= 16) return 500;
  if (level >= 10) return 350;
  if (level >= 5) return 200;
  return 100;
}
async function roleHome(creds, roleId) {
  const payload = await call("GET", BBS + EP.roleHome, {
    params: { roleId },
    headers: authHeaders(creds)
  });
  const data = obj(payload.data);
  if (!data) throw apiError("api", "\u89D2\u8272\u6570\u636E\u4E3A\u7A7A\uFF1A\u8BF7\u786E\u8BA4\u89D2\u8272 ID \u5C5E\u4E8E\u5F02\u73AF");
  const tycoonLevel = num(data.tycoonLevel, 0);
  const staminaMaxRaw = data.staminaMaxValue;
  const cityMaxRaw = data.citystaminaMaxValue;
  const cityMax = cityMaxRaw == null ? cityMaxByLevel(tycoonLevel) : num(cityMaxRaw, 0);
  const weeklyRaw = data.weekcopiesremainCnt;
  return {
    stamina: num(data.staminaValue, 0),
    staminaMax: staminaMaxRaw == null ? null : num(staminaMaxRaw, 0),
    city: num(data.citystaminaValue, 0),
    cityMax,
    cityMaxEstimated: cityMaxRaw == null,
    activity: num(data.dayvalue, 0),
    weekly: weeklyRaw == null ? null : num(weeklyRaw, 0),
    roleName: str(data.rolename),
    tycoonLevel
  };
}
async function signState(creds) {
  const payload = await call("GET", BBS + EP.signState, {
    params: { gameId: CFG.gameId },
    headers: authHeaders(creds)
  });
  const data = obj(payload.data) || {};
  return {
    todaySign: data.todaySign === true,
    days: num(data.days, 0),
    day: num(data.day, 0),
    month: num(data.month, 0),
    reSignCnt: num(data.reSignCnt, 0)
  };
}
async function resignInfo(creds) {
  const payload = await call("GET", BBS + EP.resignInfo, {
    params: { gameId: CFG.gameId },
    headers: authHeaders(creds)
  });
  const data = obj(payload.data) || {};
  return {
    coin: num(data.coin, 0),
    cost: num(data.cost, 0),
    resignCnt: num(data.resignCnt, 0),
    resignLimit: num(data.resignLimit, 0),
    todaySign: data.todaySign === true
  };
}
async function signRewards(creds, roleId) {
  const payload = await call("GET", BBS + EP.signRewards, {
    params: { gameId: CFG.gameId, roleId },
    headers: authHeaders(creds)
  });
  const out = [];
  for (const raw of list(payload.data)) {
    const item = obj(raw);
    if (!item) continue;
    out.push({ name: str(item.name), num: num(item.num, 0) });
  }
  return out;
}
async function signGame(creds, roleId) {
  if (!roleId) throw apiError("api", "\u7F3A\u5C11\u89D2\u8272 ID\uFF0C\u65E0\u6CD5\u7B7E\u5230");
  const res = await send("POST", BBS + EP.signGame, {
    form: { roleId, gameId: CFG.gameId },
    headers: authHeaders(creds)
  });
  if (res.status === 401 || res.status === 402) {
    throw apiError("auth", "\u51ED\u8BC1\u5DF2\u5931\u6548\uFF0C\u9700\u91CD\u65B0\u77ED\u4FE1\u767B\u5F55", res.status);
  }
  const payload = res.payload || {};
  const msg = str(payload.msg) || str(payload.message) || res.text;
  const code = payload.code;
  if (code === 0 || code === "0" || payload.ok === true) {
    return { result: "success", message: msg || "\u7B7E\u5230\u6210\u529F" };
  }
  for (const key of ALREADY_KEYWORDS) {
    if (msg.indexOf(key) >= 0) return { result: "already", message: msg };
  }
  for (const key of PROTOCOL_KEYWORDS) {
    if (msg.toLowerCase().indexOf(key.toLowerCase()) >= 0) {
      throw apiError("protocol", "\u7591\u4F3C\u534F\u8BAE\u6539\u7248\uFF1A" + msg.slice(0, 80), res.status);
    }
  }
  throw apiError("api", msg.slice(0, 120) || "\u7B7E\u5230\u5931\u8D25", res.status);
}
async function autoBindRole(creds, roleId) {
  if (!roleId) throw apiError("api", "\u7F3A\u5C11\u89D2\u8272 ID\uFF0C\u65E0\u6CD5\u6295\u9012");
  await call("POST", BBS + EP.autoBindRole, {
    form: { gameId: CFG.gameId, roleId },
    headers: authHeaders(creds)
  });
}
function rewardOf(rewards, state) {
  if (!rewards.length) return "";
  const index = state.todaySign ? state.days - 1 : state.days;
  if (index < 0 || index >= rewards.length) return "";
  const item = rewards[index];
  if (!item.name) return "";
  return item.name + " \xD7" + item.num;
}

// nte/ui.ts
function ratio(metric) {
  if (!metric.max || metric.max <= 0) return 0;
  const r = metric.value / metric.max;
  return r < 0 ? 0 : r > 1 ? 1 : r;
}
function metricCard(label, metric) {
  if (!metric) {
    return { type: "statusCard", label, value: "\u2014", detail: "\u672A\u91C7\u96C6", tone: "neutral" };
  }
  const head = String(metric.value);
  const detail = metric.max != null ? "\u4E0A\u9650 " + metric.max : "\u4E0A\u9650\u672A\u77E5";
  const tone = ratio(metric) <= 0.1 ? "error" : ratio(metric) <= 0.35 ? "warn" : "ok";
  return { type: "statusCard", label, value: head, detail, tone };
}
function dailyCard(view) {
  const children = [
    {
      type: "grid",
      columns: 3,
      spacing: "compact",
      children: [
        metricCard("\u672C\u6027\u50CF\u7D20", view.stamina),
        metricCard("\u90FD\u5E02\u6D3B\u529B", view.city),
        metricCard("\u6D3B\u8DC3\u5EA6", view.activity)
      ]
    }
  ];
  const entries = [];
  if (view.sign) {
    entries.push({
      key: "\u4ECA\u65E5\u7B7E\u5230",
      value: view.sign.todaySign ? "\u5DF2\u7B7E \xB7 \u7D2F\u8BA1 " + view.sign.days + " \u5929" : "\u672A\u7B7E \xB7 \u7D2F\u8BA1 " + view.sign.days + " \u5929",
      tone: view.sign.todaySign ? "ok" : "warn"
    });
    if (view.sign.reward) entries.push({ key: "\u4ECA\u65E5\u5956\u52B1", value: view.sign.reward });
  } else {
    entries.push({ key: "\u4ECA\u65E5\u7B7E\u5230", value: "\u72B6\u6001\u672A\u77E5\uFF0C\u70B9\u4E0B\u65B9\u300C\u5237\u65B0\u300D" });
  }
  if (view.weekly != null) {
    entries.push({ key: "\u5468\u672C\u5269\u4F59", value: view.weekly + " / 3 \u6B21" });
  }
  children.push({ type: "keyValue", entries });
  const footer = [view.roleName || "\u5F02\u73AF\u89D2\u8272", view.updatedAt ? "\u66F4\u65B0\u4E8E " + clockOf(view.updatedAt) : "\u5C1A\u672A\u91C7\u96C6"].filter(Boolean).join(" \xB7 ");
  children.push({ type: "text", body: footer, emphasis: "caption", card: false });
  return {
    type: "column",
    card: true,
    title: "\u4ECA\u65E5\u72B6\u6001",
    spacing: "compact",
    widget: { id: "nte-daily", title: "\u5F02\u73AF\u65E5\u5E38", size: "large" },
    children
  };
}
function actionCard(view) {
  const sign = view.sign;
  const children = [
    {
      type: "row",
      spacing: "compact",
      children: [
        { type: "button", label: "\u5237\u65B0", actionId: "refresh" },
        {
          type: "button",
          label: sign && sign.todaySign ? "\u5DF2\u7B7E\u5230" : "\u4E00\u952E\u7B7E\u5230",
          actionId: "sign",
          primary: true,
          enabled: !(sign && sign.todaySign)
        },
        { type: "button", label: "\u8865\u6295\u9012", actionId: "deliver" }
      ]
    },
    {
      type: "toggle",
      actionId: "auto_sign",
      label: "\u6BCF\u65E5\u91C7\u96C6\u65F6\u81EA\u52A8\u7B7E\u5230",
      checked: view.autoSign
    }
  ];
  if (view.note) {
    children.push({ type: "text", card: false, emphasis: "caption", tone: "ok", body: view.note });
  }
  if (view.error) {
    children.push({ type: "text", card: false, emphasis: "caption", tone: "warn", body: view.error });
  }
  if (sign) {
    children.push({
      type: "keyValue",
      entries: [
        { key: "\u7D2F\u8BA1\u7B7E\u5230", value: sign.days + " \u5929" },
        { key: "\u53EF\u8865\u7B7E", value: sign.resignCnt + " / " + sign.resignLimit + " \u6B21" },
        { key: "\u5457\u679C", value: String(sign.coin) + (sign.cost > 0 ? "\uFF08\u8865\u7B7E\u6D88\u8017 " + sign.cost + "\uFF09" : "") }
      ]
    });
  }
  children.push({
    type: "text",
    card: false,
    emphasis: "caption",
    body: "\u7B7E\u5230\u5956\u52B1\u8D70\u6E38\u620F\u5185\u90AE\u7BB1\uFF0C\u4E0D\u8FDB\u80CC\u5305\uFF1A\u7B7E\u5B8C\u5B8C\u5168\u9000\u51FA\u6E38\u620F\u518D\u8FDB\uFF0C\u90AE\u7BB1\u624D\u4F1A\u5237\u65B0\u3002\u7B7E\u5230\u53EA\u53D1\u5956\u52B1\u3001\u4E0D\u6539\u89D2\u8272\u6570\u636E\uFF0C\u91CD\u590D\u70B9\u4E0D\u4F1A\u91CD\u590D\u53D1\u5956\u3002"
  });
  return {
    type: "column",
    card: true,
    title: "\u7B7E\u5230",
    spacing: "compact",
    widget: { id: "nte-sign", title: "\u7B7E\u5230", size: "large" },
    children
  };
}
function guestCard(view) {
  return {
    type: "column",
    card: true,
    title: "\u8FD8\u6CA1\u6709\u767B\u5F55",
    widget: { id: "nte-sign", title: "\u7B7E\u5230", size: "large" },
    children: [
      {
        type: "text",
        card: false,
        body: "\u70B9\u53F3\u4E0A\u89D2\u7684\u300C\u767B\u5F55\u300D\uFF0C\u7528\u624B\u673A\u53F7 + \u77ED\u4FE1\u9A8C\u8BC1\u7801\u5B8C\u6210\u6388\u6743\u3002\u51ED\u8BC1\u53EA\u5B58\u5728\u672C\u673A\u52A0\u5BC6\u51ED\u636E\u69FD\u91CC\uFF0C\u4E0D\u4F1A\u4E0A\u4F20\u3002"
      },
      {
        type: "text",
        card: false,
        emphasis: "caption",
        tone: "warn",
        body: "\u6CE8\u610F\uFF1A\u540C\u4E00\u4E2A\u8D26\u53F7\u5728\u5B98\u65B9\u300C\u5854\u5409\u591A\u300DApp \u767B\u5F55\u540E\uFF0C\u8FD9\u91CC\u7684\u51ED\u8BC1\u4F1A\u7ACB\u523B\u5931\u6548\uFF08\u63A5\u53E3\u8FD4\u56DE 402\uFF09\uFF0C\u6838\u5BF9\u5B8C\u6570\u636E\u56DE\u6765\u9700\u8981\u91CD\u65B0\u6388\u6743\u3002"
      }
    ]
  };
}
function aboutCard(view) {
  const lines = [
    "\u53EA\u652F\u6301\u4E00\u4E2A\u8D26\u53F7\uFF1A\u63D2\u4EF6\u51ED\u636E\u69FD\u4E00\u7EC4\uFF0C\u591A\u8D26\u53F7\u9700\u8981\u88C5\u591A\u4EFD\u63D2\u4EF6\u3002",
    "\u53EA\u91C7\u5F53\u524D\u5FEB\u7167\uFF1A\u5F02\u73AF\u63A5\u53E3\u6CA1\u6709\u5386\u53F2\u6570\u636E\uFF0C\u56DE\u8865\u8FC7\u53BB\u65E5\u671F\u4F1A\u663E\u793A\u300C\u65E0\u8BB0\u5F55\u300D\u3002",
    "\u81EA\u52A8\u7B7E\u5230\u9ED8\u8BA4\u5173\u95ED\uFF0C\u6253\u5F00\u540E\u4ECD\u4F1A\u5728\u670D\u52A1\u7AEF\u300C\u4ECA\u65E5\u5DF2\u7B7E\u300D\u65F6\u8DF3\u8FC7\uFF0C\u4E0D\u4F1A\u91CD\u590D\u63D0\u4EA4\u3002",
    "\u5956\u52B1\u6295\u9012\uFF08autoBindGameRole\uFF09\u53EF\u91CD\u590D\u8C03\u7528\uFF0C\u4E0D\u6D88\u8017\u4EFB\u4F55\u8D44\u6E90\uFF1B\u7B7E\u5230\u6210\u529F\u5DF2\u81EA\u52A8\u6295\u4E00\u6B21\uFF0C\u90AE\u7BB1\u4ECD\u7A7A\u65F6\u518D\u70B9\u300C\u8865\u6295\u9012\u300D\u3002",
    "\u5468\u672C\u6B21\u6570\u662F\u5B58\u6863\u5B57\u6BB5\uFF1A\u672C\u5468\u6CA1\u8FDB\u8FC7\u6E38\u620F\u3001\u6216\u521A\u6253\u5B8C\u8FD8\u5728\u6E38\u620F\u91CC\u65F6\uFF0C\u63A5\u53E3\u4E0D\u4E0B\u53D1\u8FD9\u4E2A\u952E\uFF0C\u754C\u9762\u663E\u793A\u300C\u2014\u300D\u3002"
  ];
  if (view.error) lines.unshift("\u6700\u8FD1\u4E00\u6B21\u5931\u8D25\uFF1A" + view.error);
  return {
    type: "collapsible",
    title: "\u8BF4\u660E\u4E0E\u5DF2\u77E5\u9650\u5236",
    collapsed: true,
    summary: view.loggedIn ? view.accountName : "",
    children: lines.map((line) => ({
      type: "text",
      card: false,
      emphasis: "caption",
      body: line
    }))
  };
}
function buildDetail(view) {
  if (!view.loggedIn) return [guestCard(view), aboutCard(view)];
  return [dailyCard(view), actionCard(view), aboutCard(view)];
}

// nte/main.ts
var SLOT_PHONE = "phone";
var SLOT_TOKEN = "token";
var SLOT_UID = "uid";
var SLOT_DEVICE = "device";
var SLOT_ROLE = "role";
var FILE_SETTINGS = "settings.json";
var FILE_CACHE = "cache.json";
var FILE_DEVICE = "device.json";
var CODE_ISSUE_PATTERN = /验证码|captcha/i;
var RESEND_COOLDOWN_MS = 6e4;
var METRIC_STAMINA = "NTE_STAMINA";
var METRIC_CITY = "NTE_CITY_STAMINA";
var METRIC_ACTIVITY = "NTE_ACTIVITY";
var METRIC_WEEKLY = "NTE_WEEKLY_COPIES";
var METRIC_SIGN_DAYS = "NTE_SIGN_DAYS";
var ACTIVITY_MAX = 100;
var DEFAULT_RESIGN_LIMIT = 3;
var pendingLogin = null;
var sessionEpoch = 0;
function log(level, message) {
  try {
    if (level === "d") ctx.log.d("nte", message);
    else if (level === "i") ctx.log.i("nte", message);
    else if (level === "w") ctx.log.w("nte", message);
    else ctx.log.e("nte", message);
  } catch {
  }
}
function messageOf(e) {
  const err = asApiError(e);
  if (err) return err.message;
  if (e && typeof e === "object" && "message" in e) {
    const m = e.message;
    if (typeof m === "string" && m) return m;
  }
  return String(e);
}
function readJson(path) {
  try {
    const text = ctx.files.read(path);
    if (!text) return null;
    return JSON.parse(text);
  } catch (e) {
    log("w", "\u8BFB\u53D6 " + path + " \u5931\u8D25\uFF1A" + messageOf(e));
    return null;
  }
}
function writeJson(path, value) {
  try {
    ctx.files.write(path, JSON.stringify(value));
  } catch (e) {
    log("w", "\u5199\u5165 " + path + " \u5931\u8D25\uFF1A" + messageOf(e));
  }
}
function emptyCache() {
  return {
    at: 0,
    roleName: "",
    stamina: null,
    city: null,
    activity: null,
    weekly: null,
    sign: null,
    rejected: false,
    problem: "",
    lastError: "",
    note: "",
    lastSignDate: "",
    pendingDeliveryAt: 0
  };
}
function loadCache() {
  const raw = readJson(FILE_CACHE);
  if (!raw) return emptyCache();
  return { ...emptyCache(), ...raw };
}
var DELIVERY_RETRY_DELAY_MS = 15e3;
function queueDelivery() {
  const cache = loadCache();
  cache.pendingDeliveryAt = Date.now();
  writeJson(FILE_CACHE, cache);
  log("i", "\u5DF2\u767B\u8BB0\u7B7E\u5230\u540E\u7684\u8865\u6295\u9012\uFF0C\u7A0D\u540E\u4F1A\u81EA\u52A8\u91CD\u8BD5\u4E00\u6B21");
}
function clearPendingDelivery() {
  const cache = loadCache();
  if (!cache.pendingDeliveryAt) return;
  cache.pendingDeliveryAt = 0;
  writeJson(FILE_CACHE, cache);
}
async function flushPendingDelivery(creds) {
  const cache = loadCache();
  const at = cache.pendingDeliveryAt;
  if (!at) return;
  const elapsed = Date.now() - at;
  if (elapsed < DELIVERY_RETRY_DELAY_MS) return;
  cache.pendingDeliveryAt = 0;
  writeJson(FILE_CACHE, cache);
  try {
    const role = creds.role || await ensureRole(creds);
    await autoBindRole(apiCreds(creds), role);
    cache.note = "\u7B7E\u5230\u5956\u52B1\u5DF2\u81EA\u52A8\u8865\u6295\uFF1B\u5B8C\u5168\u9000\u51FA\u6E38\u620F\u518D\u8FDB\u624D\u80FD\u770B\u5230\u90AE\u4EF6";
    log("i", "\u5EF6\u8FDF\u8865\u6295\u9012\u5B8C\u6210\uFF08\u8DDD\u7B7E\u5230 " + Math.round(elapsed / 1e3) + " \u79D2\uFF09");
  } catch (e) {
    log("w", "\u5EF6\u8FDF\u8865\u6295\u9012\u5931\u8D25\uFF1A" + messageOf(e));
    cache.note = "\u81EA\u52A8\u8865\u6295\u672A\u6210\u529F\uFF0C\u8BF7\u70B9\u300C\u8865\u6295\u9012\u300D\u518D\u8BD5\u4E00\u6B21";
  }
  writeJson(FILE_CACHE, cache);
}
function loadSettings() {
  const raw = readJson(FILE_SETTINGS);
  return { autoSign: raw ? raw.autoSign === true : false };
}
function saveSettings(settings) {
  writeJson(FILE_SETTINGS, settings);
}
function deviceId() {
  const saved = readJson(FILE_DEVICE);
  if (saved && saved.id) return saved.id;
  const bytes = ctx.crypto.randomBytes(16);
  let id = "";
  for (let i = 0; i < bytes.length; i++) {
    const h = (bytes[i] & 255).toString(16);
    id += h.length === 1 ? "0" + h : h;
  }
  writeJson(FILE_DEVICE, { id });
  return id;
}
function loadCreds() {
  try {
    const token = ctx.credentials.get(SLOT_TOKEN);
    const uid = ctx.credentials.get(SLOT_UID);
    if (!token || !uid) return null;
    return {
      phone: ctx.credentials.get(SLOT_PHONE) || "",
      token,
      uid,
      device: ctx.credentials.get(SLOT_DEVICE) || deviceId(),
      role: ctx.credentials.get(SLOT_ROLE) || ""
    };
  } catch (e) {
    log("e", "\u8BFB\u53D6\u51ED\u636E\u5931\u8D25\uFF1A" + messageOf(e));
    return null;
  }
}
function saveCreds(creds) {
  ctx.credentials.put(SLOT_PHONE, creds.phone);
  ctx.credentials.put(SLOT_TOKEN, creds.token);
  ctx.credentials.put(SLOT_UID, creds.uid);
  ctx.credentials.put(SLOT_DEVICE, creds.device);
  ctx.credentials.put(SLOT_ROLE, creds.role);
}
function apiCreds(creds) {
  return { token: creds.token, uid: creds.uid, device: creds.device, role: creds.role };
}
function isAuthError(e) {
  const err = asApiError(e);
  return !!err && err.kind === "auth";
}
function markRejected(message) {
  const cache = loadCache();
  cache.rejected = true;
  cache.problem = "auth";
  cache.lastError = message;
  writeJson(FILE_CACHE, cache);
}
function markProblem(problem, message) {
  const cache = loadCache();
  cache.problem = problem;
  cache.lastError = message;
  writeJson(FILE_CACHE, cache);
}
async function ensureRole(creds) {
  if (creds.role) return creds.role;
  const roles = await getGameRoles(apiCreds(creds));
  if (!roles.length) {
    throw apiError("api", "\u8FD9\u4E2A\u8D26\u53F7\u4E0B\u6CA1\u6709\u5F02\u73AF\u89D2\u8272\uFF1A\u786E\u8BA4\u5DF2\u5728\u6E38\u620F\u91CC\u521B\u5EFA\u89D2\u8272\uFF0C\u6216\u7A0D\u540E\u91CD\u8BD5");
  }
  const first = roles[0];
  creds.role = first.roleId;
  saveCreds(creds);
  const cache = loadCache();
  if (first.roleName) {
    cache.roleName = first.roleName;
    writeJson(FILE_CACHE, cache);
  }
  log("i", "\u8865\u53D6\u5230\u89D2\u8272 " + first.roleId + "\uFF08" + (first.roleName || "\u672A\u547D\u540D") + "\uFF09");
  return first.roleId;
}
async function collect(creds, withRewards) {
  const role = await ensureRole(creds);
  const ac = apiCreds(creds);
  const snap = await roleHome(ac, role);
  let state = null;
  let resign = null;
  try {
    state = await signState(ac);
  } catch (e) {
    if (isAuthError(e)) throw e;
    log("w", "\u7B7E\u5230\u72B6\u6001\u67E5\u8BE2\u5931\u8D25\uFF1A" + messageOf(e));
  }
  try {
    resign = await resignInfo(ac);
  } catch (e) {
    if (isAuthError(e)) throw e;
    log("w", "\u8865\u7B7E\u4FE1\u606F\u67E5\u8BE2\u5931\u8D25\uFF1A" + messageOf(e));
  }
  let reward = "";
  if (withRewards && state) {
    try {
      reward = rewardOf(await signRewards(ac, role), state);
    } catch (e) {
      log("w", "\u5956\u52B1\u8868\u67E5\u8BE2\u5931\u8D25\uFF1A" + messageOf(e));
    }
  }
  return { snap, state, resign, reward };
}
function commit(creds, data, note) {
  const cache = loadCache();
  cache.at = Date.now();
  cache.roleName = data.snap.roleName || cache.roleName;
  cache.stamina = { value: data.snap.stamina, max: data.snap.staminaMax };
  cache.city = { value: data.snap.city, max: data.snap.cityMax };
  cache.activity = { value: data.snap.activity, max: ACTIVITY_MAX };
  cache.weekly = data.snap.weekly;
  if (data.state) {
    cache.sign = {
      todaySign: data.state.todaySign,
      days: data.state.days,
      resignCnt: data.resign ? data.resign.resignCnt : data.state.reSignCnt,
      resignLimit: data.resign && data.resign.resignLimit > 0 ? data.resign.resignLimit : DEFAULT_RESIGN_LIMIT,
      coin: data.resign ? data.resign.coin : 0,
      cost: data.resign ? data.resign.cost : 0,
      reward: data.reward || (cache.sign ? cache.sign.reward : "")
    };
  }
  cache.rejected = false;
  cache.problem = "";
  cache.lastError = "";
  if (note) cache.note = note;
  writeJson(FILE_CACHE, cache);
  log("i", "\u91C7\u96C6\u5B8C\u6210\uFF1A" + (cache.roleName || creds.phone || "\u5F02\u73AF\u89D2\u8272") + " \u6D3B\u8DC3\u5EA6 " + data.snap.activity);
}
function toMetrics(data) {
  const out = [];
  out.push({ metricKey: METRIC_STAMINA, value: data.snap.stamina });
  out.push({ metricKey: METRIC_CITY, value: data.snap.city });
  out.push({ metricKey: METRIC_ACTIVITY, value: data.snap.activity });
  if (data.snap.weekly != null) out.push({ metricKey: METRIC_WEEKLY, value: data.snap.weekly });
  if (data.state) out.push({ metricKey: METRIC_SIGN_DAYS, value: data.state.days });
  return out;
}
function fetchFailure(e) {
  const err = asApiError(e);
  if (!err) {
    const message = messageOf(e);
    markProblem("unknown", message);
    return { status: "failure", message };
  }
  if (err.kind === "auth") {
    markRejected(err.message);
    return { status: "authRequired", message: err.message };
  }
  if (err.kind === "network") {
    return { status: "temporary", message: err.message, retryAfterSeconds: 120 };
  }
  if (err.kind === "protocol") {
    markProblem("protocol", err.message);
    return { status: "failure", message: err.message };
  }
  if (err.status && err.status >= 500) {
    return { status: "temporary", message: err.message, retryAfterSeconds: 300 };
  }
  markProblem("api", err.message);
  return { status: "failure", message: err.message };
}
async function fetch(date) {
  const creds = loadCreds();
  if (!creds) {
    return { status: "authRequired", message: "\u672A\u767B\u5F55\uFF1A\u70B9\u300C\u767B\u5F55\u300D\uFF0C\u7528\u624B\u673A\u53F7 + \u77ED\u4FE1\u9A8C\u8BC1\u7801\u6388\u6743\u5F02\u73AF\u8D26\u53F7" };
  }
  const today = todayString();
  if (date && date !== today) {
    return { status: "empty", reason: "\u5F02\u73AF\u53EA\u63D0\u4F9B\u5F53\u524D\u89D2\u8272\u5FEB\u7167\uFF0C" + date + " \u6CA1\u6709\u53EF\u91C7\u96C6\u7684\u5386\u53F2\u6570\u636E" };
  }
  try {
    await flushPendingDelivery(creds);
    const settings = loadSettings();
    let data = await collect(creds, false);
    if (settings.autoSign && data.state && !data.state.todaySign) {
      const cache = loadCache();
      if (cache.lastSignDate === today) {
        log("i", "\u4ECA\u5929\u5DF2\u7531\u672C\u63D2\u4EF6\u63D0\u4EA4\u8FC7\u7B7E\u5230\uFF0C\u8DF3\u8FC7\u81EA\u52A8\u7B7E\u5230");
      } else {
        const result = await signGame(apiCreds(creds), await ensureRole(creds));
        log("i", "\u81EA\u52A8\u7B7E\u5230\uFF1A" + result.result + "\uFF08" + result.message + "\uFF09");
        try {
          await autoBindRole(apiCreds(creds), await ensureRole(creds));
        } catch (e) {
          log("w", "\u81EA\u52A8\u6295\u9012\u5931\u8D25\uFF1A" + messageOf(e));
        }
        const fresh = loadCache();
        fresh.lastSignDate = today;
        writeJson(FILE_CACHE, fresh);
        queueDelivery();
        data = await collect(creds, false);
      }
    }
    commit(creds, data);
    return toMetrics(data);
  } catch (e) {
    log("e", "\u91C7\u96C6\u5931\u8D25\uFF1A" + messageOf(e));
    return fetchFailure(e);
  }
}
function needPhone(hint) {
  return {
    type: "needInput",
    prompt: "\u8F93\u5165\u5F02\u73AF\u8D26\u53F7\u7ED1\u5B9A\u7684\u624B\u673A\u53F7\uFF0C\u4F1A\u6536\u5230\u4E00\u6761\u77ED\u4FE1\u9A8C\u8BC1\u7801",
    fields: [
      {
        name: SLOT_PHONE,
        displayName: "\u624B\u673A\u53F7",
        secret: false,
        hint: hint || "11 \u4F4D\u5927\u9646\u624B\u673A\u53F7"
      }
    ]
  };
}
function needCode(pending, prompt) {
  const elapsed = Math.floor((Date.now() - pending.sentAt) / 1e3);
  const left = Math.max(0, 600 - elapsed);
  return {
    type: "needInput",
    prompt: prompt || "\u9A8C\u8BC1\u7801\u5DF2\u53D1\u9001\u81F3 " + maskPhone(pending.phone) + "\uFF08\u4F1A\u8BDD\u5269\u4F59 " + Math.ceil(left / 60) + " \u5206\u949F\uFF09",
    fields: [
      {
        name: "code",
        displayName: "\u77ED\u4FE1\u9A8C\u8BC1\u7801",
        secret: false,
        hint: "4\u20138 \u4F4D\u6570\u5B57"
      }
    ]
  };
}
function digits(value) {
  return String(value || "").replace(/\D/g, "");
}
async function login(inputs, options) {
  const form = inputs || {};
  const intent = options && options.intent ? String(options.intent).toLowerCase() : void 0;
  const epoch = sessionEpoch;
  try {
    if (intent === "abandon") {
      pendingLogin = null;
      return { type: "success" };
    }
    if (intent === "restart") {
      pendingLogin = null;
      return needPhone("");
    }
    if (intent === "open") {
      return pendingLogin ? needCode(pendingLogin) : needPhone("");
    }
    if (intent === "submit" && pendingLogin && !form[SLOT_PHONE] && !form.code) {
      pendingLogin = null;
      return needPhone("");
    }
    if (!pendingLogin) {
      const phone = digits(form[SLOT_PHONE] || form.account);
      if (!phone) return needPhone("");
      if (!/^1[3-9]\d{9}$/.test(phone)) {
        return { type: "failure", message: "\u624B\u673A\u53F7\u683C\u5F0F\u4E0D\u5BF9\uFF1A\u8BF7\u8F93\u5165 11 \u4F4D\u5927\u9646\u624B\u673A\u53F7" };
      }
      const device = deviceId();
      await sendCaptcha(phone, device);
      pendingLogin = { phone, device, sentAt: Date.now() };
      log("i", "\u9A8C\u8BC1\u7801\u5DF2\u53D1\u9001\u81F3 " + maskPhone(phone));
      return needCode(pendingLogin);
    }
    const pending = pendingLogin;
    const code = digits(form.code || form.otp || form.captcha);
    if (!code) {
      if (!form[SLOT_PHONE]) {
        pendingLogin = null;
        return needPhone("");
      }
      return needCode(pending);
    }
    if (!/^\d{4,8}$/.test(code)) {
      return { type: "failure", message: "\u9A8C\u8BC1\u7801\u5E94\u4E3A 4\u20138 \u4F4D\u6570\u5B57" };
    }
    const tiger = await smsLogin(pending.phone, code, pending.device);
    log("i", "\u77ED\u4FE1\u767B\u5F55\u547D\u4E2D " + tiger.variant);
    let uc;
    try {
      uc = await ucLogin(tiger.token, tiger.userId, pending.device);
    } catch (e) {
      throw apiError("api", "\u77ED\u4FE1\u5DF2\u9A8C\u8BC1\uFF0C\u4F46\u7528\u6237\u4E2D\u5FC3\u6362\u4EE4\u724C\u5931\u8D25\uFF1A" + messageOf(e));
    }
    if (!uc.accessToken) return { type: "failure", message: "\u767B\u5F55\u672A\u62FF\u5230\u8BBF\u95EE\u4EE4\u724C\uFF0C\u8BF7\u7A0D\u540E\u91CD\u8BD5" };
    let role = "";
    try {
      const roles = await getGameRoles({ token: uc.accessToken, uid: uc.uid, device: pending.device, role: "" });
      if (roles.length) role = roles[0].roleId;
      else log("w", "\u8D26\u53F7\u4E0B\u6CA1\u6709\u53D6\u5230\u5F02\u73AF\u89D2\u8272\uFF0C\u7A0D\u540E\u91C7\u96C6\u65F6\u4F1A\u91CD\u8BD5");
    } catch (e) {
      log("w", "\u53D6\u89D2\u8272\u5931\u8D25\uFF08\u7A0D\u540E\u91CD\u8BD5\uFF09\uFF1A" + messageOf(e));
    }
    if (epoch !== sessionEpoch) return { type: "failure", message: "\u767B\u5F55\u5DF2\u53D6\u6D88" };
    saveCreds({
      phone: maskPhone(pending.phone),
      token: uc.accessToken,
      uid: uc.uid,
      device: pending.device,
      role
    });
    const saved = loadCreds();
    if (!saved) {
      const tokenOk = !!ctx.credentials.get(SLOT_TOKEN);
      const uidOk = !!ctx.credentials.get(SLOT_UID);
      log("e", "\u51ED\u8BC1\u5199\u5165\u540E\u8BFB\u4E0D\u56DE\uFF1Atoken=" + (tokenOk ? "\u6709" : "\u7A7A") + "\uFF0Cuid=" + (uidOk ? "\u6709" : "\u7A7A"));
      pendingLogin = null;
      return {
        type: "failure",
        message: "\u767B\u5F55\u6210\u529F\uFF0C\u4F46\u51ED\u8BC1\u6CA1\u80FD\u4FDD\u5B58\uFF08token " + (tokenOk ? "\u6B63\u5E38" : "\u4E3A\u7A7A") + "\u3001uid " + (uidOk ? "\u6B63\u5E38" : "\u4E3A\u7A7A") + "\uFF09\u3002\u8BF7\u91CD\u8BD5\uFF1B\u82E5\u53CD\u590D\u51FA\u73B0\uFF0C\u662F\u5BBF\u4E3B\u5B58\u50A8\u5F02\u5E38\u3002"
      };
    }
    pendingLogin = null;
    const cache = emptyCache();
    cache.note = "\u767B\u5F55\u6210\u529F\uFF0C\u6B63\u5728\u91C7\u96C6\u7B2C\u4E00\u4EFD\u6570\u636E";
    writeJson(FILE_CACHE, cache);
    log("i", "\u767B\u5F55\u6210\u529F uid=" + uc.uid.slice(0, 4) + "***\uFF0C\u89D2\u8272=" + (role || "\u5F85\u8865\u53D6") + "\uFF0Ctoken \u957F\u5EA6=" + uc.accessToken.length);
    return { type: "success" };
  } catch (e) {
    const err = asApiError(e);
    if (err && err.kind === "api" && pendingLogin && CODE_ISSUE_PATTERN.test(err.message)) {
      const elapsed = Date.now() - pendingLogin.sentAt;
      if (elapsed < RESEND_COOLDOWN_MS) {
        const wait = Math.ceil((RESEND_COOLDOWN_MS - elapsed) / 1e3);
        log("w", "\u9A8C\u8BC1\u7801\u672A\u901A\u8FC7\uFF0C\u51B7\u5374\u4E2D\uFF1A\u8FD8\u9700 " + wait + " \u79D2");
        return needCode(pendingLogin, "\u8FD9\u4E2A\u9A8C\u8BC1\u7801\u6CA1\u901A\u8FC7\uFF08" + err.message + "\uFF09\uFF0C" + wait + " \u79D2\u540E\u518D\u63D0\u4EA4\u4F1A\u91CD\u53D1\u65B0\u7801");
      }
      try {
        await sendCaptcha(pendingLogin.phone, pendingLogin.device);
        pendingLogin = { phone: pendingLogin.phone, device: pendingLogin.device, sentAt: Date.now() };
        log("i", "\u9A8C\u8BC1\u7801\u5DF2\u91CD\u53D1\u81F3 " + maskPhone(pendingLogin.phone));
        return needCode(pendingLogin, "\u539F\u9A8C\u8BC1\u7801\u5DF2\u5931\u6548\uFF08" + err.message + "\uFF09\uFF0C\u5DF2\u91CD\u65B0\u53D1\u9001\u65B0\u9A8C\u8BC1\u7801");
      } catch (resendError) {
        log("w", "\u91CD\u53D1\u9A8C\u8BC1\u7801\u5931\u8D25\uFF1A" + messageOf(resendError));
        pendingLogin = null;
        return { type: "failure", message: "\u9A8C\u8BC1\u7801\u5931\u6548\uFF0C\u4E14\u91CD\u53D1\u5931\u8D25\uFF1A" + messageOf(resendError) };
      }
    }
    pendingLogin = null;
    log("e", "\u767B\u5F55\u5931\u8D25\uFF1A" + messageOf(e));
    return { type: "failure", message: messageOf(e) };
  }
}
async function logout() {
  sessionEpoch++;
  pendingLogin = null;
  try {
    ctx.credentials.clear();
  } catch (e) {
    log("w", "\u6E05\u7A7A\u51ED\u636E\u5931\u8D25\uFF1A" + messageOf(e));
  }
  const settings = loadSettings();
  writeJson(FILE_CACHE, emptyCache());
  saveSettings(settings);
}
async function authState() {
  try {
    const creds = loadCreds();
    if (!creds) return { state: "loggedOut" };
    const cache = loadCache();
    if (cache.rejected) {
      return { state: "expired", message: "\u51ED\u8BC1\u5DF2\u88AB\u9876\u6389\uFF08\u5728\u5B98\u65B9 App \u767B\u5F55\u8FC7\uFF09\uFF0C\u8BF7\u91CD\u65B0\u6388\u6743" };
    }
    return creds.phone ? { state: "loggedIn", accountName: creds.phone } : { state: "loggedIn" };
  } catch (e) {
    log("e", "authState \u5931\u8D25\uFF1A" + messageOf(e));
    return { state: "loggedOut" };
  }
}
async function health() {
  const creds = loadCreds();
  if (!creds) return { status: "degraded", message: "\u5C1A\u672A\u767B\u5F55\u5F02\u73AF\u8D26\u53F7" };
  const cache = loadCache();
  if (cache.rejected) return { status: "broken", message: "\u51ED\u8BC1\u5DF2\u5931\u6548\uFF1A" + (cache.lastError || "\u9700\u8981\u91CD\u65B0\u77ED\u4FE1\u767B\u5F55") };
  if (cache.problem === "protocol") {
    return { status: "broken", message: "\u63A5\u53E3\u7591\u4F3C\u6539\u7248\uFF1A" + cache.lastError };
  }
  if (cache.problem) return { status: "degraded", message: cache.lastError };
  return { status: "healthy" };
}
function viewOf() {
  const creds = loadCreds();
  const cache = loadCache();
  return {
    loggedIn: !!creds,
    accountName: creds ? creds.phone : "",
    roleName: cache.roleName,
    updatedAt: cache.at,
    stamina: cache.stamina,
    city: cache.city,
    activity: cache.activity,
    weekly: cache.weekly,
    sign: cache.sign,
    autoSign: loadSettings().autoSign,
    note: cache.note,
    error: cache.lastError
  };
}
async function detailUi() {
  try {
    const creds = loadCreds();
    if (creds) await flushPendingDelivery(creds);
    return buildDetail(viewOf());
  } catch (e) {
    log("e", "detailUi \u5931\u8D25\uFF1A" + messageOf(e));
    return [{ type: "text", body: "\u8BFB\u53D6\u672C\u5730\u6570\u636E\u5931\u8D25\uFF0C\u8BF7\u91CD\u65B0\u767B\u5F55\u6216\u91CD\u542F\u63D2\u4EF6", tone: "error" }];
  }
}
async function headerUi() {
  try {
    if (!loadCreds()) return [];
    const cache = loadCache();
    if (!cache.at) return [];
    const cards = [];
    if (cache.stamina) {
      cards.push({
        id: "nte-stamina",
        // 顶栏卡片带 actionId 时，宿主点按会回传 onAction 并自动重读顶栏；
        // 不写 actionId 则只是跳转到插件详情页。这里要的是「点一下就刷新」。
        title: "\u672C\u6027\u50CF\u7D20\uFF08\u70B9\u51FB\u5237\u65B0\uFF09",
        icon: "battery-3",
        value: cache.stamina.max != null ? cache.stamina.value + "/" + cache.stamina.max : String(cache.stamina.value),
        caption: "\u5F02\u73AF" + (cache.roleName ? " \xB7 " + cache.roleName : ""),
        actionId: "refresh"
      });
    }
    if (cache.sign) {
      cards.push({
        id: "nte-sign",
        title: "\u4ECA\u65E5\u7B7E\u5230",
        icon: "calendar-check",
        value: cache.sign.todaySign ? "\u5DF2\u7B7E" : "\u672A\u7B7E",
        caption: "\u7D2F\u8BA1 " + cache.sign.days + " \u5929",
        tone: cache.sign.todaySign ? "DEFAULT" : "WARNING",
        actionId: "sign"
      });
    }
    return cards;
  } catch (e) {
    log("w", "headerUi \u5931\u8D25\uFF1A" + messageOf(e));
    return [];
  }
}
function requireCreds() {
  const creds = loadCreds();
  if (!creds) throw apiError("auth", "\u8FD8\u6CA1\u767B\u5F55\uFF1A\u5148\u70B9\u300C\u767B\u5F55\u300D\u5B8C\u6210\u77ED\u4FE1\u6388\u6743");
  return creds;
}
function uiRoot() {
  return { type: "column", card: false, spacing: "compact", children: buildDetail(viewOf()) };
}
async function doRefresh() {
  const creds = requireCreds();
  await flushPendingDelivery(creds);
  const data = await collect(creds, true);
  commit(creds, data, "\u5DF2\u5237\u65B0");
  return { type: "refreshUi", root: uiRoot() };
}
async function doSign() {
  const creds = requireCreds();
  const role = await ensureRole(creds);
  const ac = apiCreds(creds);
  const state = await signState(ac);
  let note;
  if (state.todaySign) {
    await autoBindRole(ac, role);
    queueDelivery();
    note = "\u4ECA\u65E5\u5DF2\u5728\u6E38\u620F\u5185\u7B7E\u5230\uFF08\u7D2F\u8BA1 " + state.days + " \u5929\uFF09\uFF0C\u5DF2\u91CD\u65B0\u89E6\u53D1\u6295\u9012\uFF0C\u7A0D\u540E\u8FD8\u4F1A\u81EA\u52A8\u8865\u4E00\u6B21";
  } else {
    const result = await signGame(ac, role);
    try {
      await autoBindRole(ac, role);
    } catch (e) {
      log("w", "\u7B7E\u5230\u6210\u529F\u4F46\u6295\u9012\u5931\u8D25\uFF1A" + messageOf(e));
      note = "\u7B7E\u5230\u6210\u529F\uFF0C\u9996\u6B21\u6295\u9012\u6CA1\u6210\u529F\uFF1B\u7A0D\u540E\u4F1A\u81EA\u52A8\u91CD\u8BD5\u4E00\u6B21\uFF0C\u4E0D\u5FC5\u624B\u52A8\u70B9";
      const cache = loadCache();
      cache.lastSignDate = todayString();
      cache.note = note;
      writeJson(FILE_CACHE, cache);
      queueDelivery();
      const data2 = await collect(creds, true);
      commit(creds, data2, note);
      return { type: "refreshUi", root: uiRoot() };
    }
    note = result.result === "success" ? "\u7B7E\u5230\u6210\u529F\uFF0C\u5DF2\u6295\u9012\u4E00\u6B21\uFF1B\u7A0D\u540E\u4F1A\u81EA\u52A8\u8865\u6295\uFF0C\u9000\u51FA\u6E38\u620F\u91CD\u8FDB\u53EF\u89C1\u90AE\u4EF6" : "\u670D\u52A1\u7AEF\u5224\u5B9A\u4ECA\u65E5\u5DF2\u7B7E\uFF0C\u5DF2\u8865\u6295\u9012";
    queueDelivery();
    const fresh = loadCache();
    fresh.lastSignDate = todayString();
    writeJson(FILE_CACHE, fresh);
  }
  const data = await collect(creds, true);
  commit(creds, data, note);
  log("i", note);
  return { type: "refreshUi", root: uiRoot() };
}
async function doDeliver() {
  const creds = requireCreds();
  const role = await ensureRole(creds);
  await autoBindRole(apiCreds(creds), role);
  clearPendingDelivery();
  const cache = loadCache();
  cache.note = "\u5DF2\u89E6\u53D1\u6295\u9012\uFF08\u5E42\u7B49\u3001\u4E0D\u6D88\u8017\u8D44\u6E90\uFF09\uFF1B\u5B8C\u5168\u9000\u51FA\u6E38\u620F\u518D\u8FDB\u624D\u80FD\u770B\u5230\u90AE\u4EF6";
  writeJson(FILE_CACHE, cache);
  log("i", "\u624B\u52A8\u8865\u6295\u9012\u5B8C\u6210");
  return { type: "refreshUi", root: uiRoot() };
}
function doToggleAutoSign(value) {
  const settings = loadSettings();
  settings.autoSign = value === "true";
  saveSettings(settings);
  const cache = loadCache();
  cache.note = settings.autoSign ? "\u81EA\u52A8\u7B7E\u5230\u5DF2\u5F00\u542F\uFF1A\u6BCF\u6B21\u91C7\u96C6\u65F6\u82E5\u670D\u52A1\u7AEF\u663E\u793A\u672A\u7B7E\uFF0C\u4F1A\u81EA\u52A8\u63D0\u4EA4\u4E00\u6B21" : "\u81EA\u52A8\u7B7E\u5230\u5DF2\u5173\u95ED\uFF1A\u53EA\u6709\u624B\u52A8\u70B9\u300C\u4E00\u952E\u7B7E\u5230\u300D\u624D\u4F1A\u63D0\u4EA4";
  writeJson(FILE_CACHE, cache);
  log("i", "\u81EA\u52A8\u7B7E\u5230=" + settings.autoSign);
  return { type: "refreshUi", root: uiRoot() };
}
async function onAction(actionId, value) {
  try {
    if (actionId === "refresh") return await doRefresh();
    if (actionId === "sign") return await doSign();
    if (actionId === "deliver") return await doDeliver();
    if (actionId === "auto_sign") return doToggleAutoSign(value);
    return { type: "noop" };
  } catch (e) {
    log("e", "\u52A8\u4F5C " + actionId + " \u5931\u8D25\uFF1A" + messageOf(e));
    if (isAuthError(e)) markRejected(messageOf(e));
    return { type: "showMessage", text: messageOf(e) };
  }
}
export {
  authState,
  detailUi,
  fetch,
  headerUi,
  health,
  login,
  logout,
  onAction
};
