// 异环协议层：端点、签名、请求、字段映射。
//
// 全部事实来自原工具的 adapters/1.2.8.json（塔吉多 App 1.2.8，异环 gameId=1289）。
// 这一层只负责「说什么话」，不碰任何契约（fetch / login / UI）：
// 换协议版本时只改本文件，main.ts 不动。
//
// ## 三条协议事实（写错任何一条都会表现为「参数错误」）
//
// 1. `ds` 头 = `ts,nonce,md5(ts+nonce+appVersion+dsSecret)`，用于业务接口；
// 2. 表单 `sign` = `md5(按 key 排序拼接所有值 + secret)`，用于登录类接口；
// 3. 短信登录的 `cellphone` / `captcha` 不是明文，是 AES-128-ECB(secret 后 16 位)。
//
// ## 错误分级
//
// 402/401 = 凭证失效（需要重新短信登录，不是网络问题）；
// msg 里出现签名/版本类关键词 = 官方改版；
// 其余非 0 code = 普通业务错误。三者对用户的处置完全不同，不能混成一句「失败」。

/// <reference path="../types/index.d.ts" />

import { aesEcbBase64 } from './aes.js';
import { md5Hex, num, str } from './util.js';

// ---------------------------------------------------------------------------
// 协议常量
// ---------------------------------------------------------------------------

const BBS = 'https://bbs-api.tajiduo.com';
const LAOHU = 'https://user.laohu.com';

const CFG = {
    gameId: '1289',
    appVersion: '1.2.8',
    appIdLaohu: '10550',
    appIdUserCenter: '10551',
    secret: '89155cc4e8634ec5b1b6364013b23e3e',
    cloudSecret: 'f1b7f11fc3774f898e387368cce4da04',
    dsSecret: 'pUds3dfMkl',
    userAgent: 'okhttp/4.12.0',
    deviceModel: 'LGE-AN10',
    sdkVersion: '4.129.0',
    deviceSys: '12',
    bid: 'com.pwrd.htassistant',
    channelId: '1',
    areaCodeId: '1',
};

const EP = {
    sendCaptcha: '/m/newApi/sendPhoneCaptchaWithOutLogin',
    checkCaptcha: '/m/newApi/checkPhoneCaptchaWithOutLogin',
    smsLogin: '/openApi/sms/new/login',
    ucLoginV2: '/usercenter/api/loginV2',
    getGameRoles: '/usercenter/api/v2/getGameRoles',
    roleHome: '/apihub/awapi/yh/roleHome',
    signState: '/apihub/awapi/signin/state',
    signRewards: '/apihub/awapi/sign/rewards',
    signRewardRecords: '/apihub/awapi/sign/reward_records',
    signGame: '/apihub/awapi/sign',
    resignInfo: '/apihub/awapi/resign_info',
    autoBindRole: '/usercenter/api/autoBindGameRole',
};

/** 业务接口需要的凭据（不含手机号，那个只用于显示） */
export interface ApiCreds {
    token: string;
    uid: string;
    device: string;
    role: string;
}

export type ApiErrorKind = 'network' | 'auth' | 'protocol' | 'api';

export interface ApiError {
    isApiError: true;
    kind: ApiErrorKind;
    message: string;
    status?: number;
}

export function apiError(kind: ApiErrorKind, message: string, status?: number): ApiError {
    return { isApiError: true, kind, message, status };
}

/** 把 catch 到的任意值收敛成 ApiError（非本层抛出的当作普通异常） */
export function asApiError(e: unknown): ApiError | null {
    if (e && typeof e === 'object' && (e as ApiError).isApiError === true) return e as ApiError;
    return null;
}

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

function obj(value: unknown): Record<string, unknown> | null {
    return value && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : null;
}

function list(value: unknown): unknown[] {
    return Array.isArray(value) ? value : [];
}

function nowSec(): string {
    return String(Math.floor(Date.now() / 1000));
}

let randomCounter = 0;

function randomText(length: number): string {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    let out = '';
    for (let i = 0; i < length; i++) {
        out += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    randomCounter = (randomCounter + 1) % 97;
    return out;
}

function query(params: Record<string, string>): string {
    const parts: string[] = [];
    for (const key of Object.keys(params)) {
        parts.push(encodeURIComponent(key) + '=' + encodeURIComponent(params[key]));
    }
    return parts.length ? '?' + parts.join('&') : '';
}

// ---------------------------------------------------------------------------
// 签名
// ---------------------------------------------------------------------------

/** `ds` 头：ts,nonce,md5(ts+nonce+appVersion+dsSecret)。每次请求都要新的 */
export function makeDs(appVersion: string): string {
    const ts = nowSec();
    const nonce = randomText(8);
    const digest = md5Hex(ts + nonce + appVersion + CFG.dsSecret);
    return ts + ',' + nonce + ',' + digest;
}

/** 表单签名：按 key 排序后拼接所有值，再加 secret 做 MD5 */
function signParams(params: Record<string, string>): string {
    const keys = Object.keys(params).sort();
    let joined = '';
    for (const key of keys) joined += params[key];
    return md5Hex(joined + CFG.secret);
}

function baseHeaders(): Record<string, string> {
    return {
        platform: 'android',
        Accept: 'application/json, text/plain, */*',
    };
}

/** 表单请求的头：显式补上 Content-Type，别再指望宿主替我们声明 */
function formHeaders(headers: Record<string, string>): Record<string, string> {
    const out: Record<string, string> = {};
    for (const key of Object.keys(headers)) out[key] = headers[key];
    out['Content-Type'] = FORM_CONTENT_TYPE;
    return out;
}

function authHeaders(creds: ApiCreds): Record<string, string> {
    return {
        ...baseHeaders(),
        authorization: creds.token,
        uid: creds.uid,
        deviceid: creds.device,
        appversion: CFG.appVersion,
        'debug-uid': '3',
        ds: makeDs(CFG.appVersion),
    };
}

// ---------------------------------------------------------------------------
// 请求
// ---------------------------------------------------------------------------

interface RawResponse {
    status: number;
    payload: Record<string, unknown> | null;
    text: string;
}

const FORM_CONTENT_TYPE = 'application/x-www-form-urlencoded';

/**
 * 表单请求的判定：服务端说「缺少参数appId或者channelId或者t或者sign」。
 *
 * 线上实测（同一份参数只换 Content-Type）：
 * - 声明成表单 → `{"code":0,"message":"手机短信发送成功"}`
 * - 声明成 JSON → `{"code":400,"message":"缺少参数appId或者channelId或者t或者sign"}`
 *
 * 也就是说这条报错**不代表参数没传**，而是服务端没把 body 当表单解析。
 * 宿主若没有给 `postForm` 强制表单声明，body 是表单文本、声明却是 JSON，
 * 服务端解析出全空值，只回这一句通用提示。
 */
function missingFormParams(res: { status: number; json?: unknown; body?: string }): boolean {
    const payload = res && typeof res.json === 'object' && res.json ? (res.json as Record<string, unknown>) : null;
    const msg = (payload ? str(payload.message) || str(payload.msg) : '') || '';
    if (msg.indexOf('缺少参数') >= 0) return true;
    const text = typeof res?.body === 'string' ? res.body : '';
    return text.indexOf('缺少参数') >= 0;
}

async function send(
    method: 'GET' | 'POST',
    url: string,
    opts: {
        params?: Record<string, string>;
        form?: Record<string, string>;
        headers?: Record<string, string>;
    },
): Promise<RawResponse> {
    const target = opts.params ? url + query(opts.params) : url;
    const headers = opts.headers || {};
    let res;
    try {
        if (method === 'GET') {
            res = await ctx.http.get(target, { headers, userAgent: CFG.userAgent, timeoutMs: 20000 });
        } else {
            // 必须显式给 contentType：仅靠 `postForm` 的隐含声明，在部分宿主版本上
            // 会退化成 JSON 声明，表现为服务端「缺少参数」。多写一行，少一轮排查。
            const form = opts.form || {};
            res = await ctx.http.postForm(target, form, {
                headers: formHeaders(headers),
                contentType: FORM_CONTENT_TYPE,
                userAgent: CFG.userAgent,
                timeoutMs: 20000,
            });
            if (missingFormParams(res)) {
                // 兜底：宿主没认上面的 contentType 时，自己拼表单串走普通 POST，
                // 把头写死在请求上。服务端拒绝的那一次没有产生副作用（它压根没解析
                // 出参数），所以重发是安全的，不会重复发短信或重复签到。
                ctx.log.w('http', '表单声明未被宿主生效，改用显式 form 串重发：' + target.split('?')[0]);
                res = await ctx.http.post(target, ctx.http.form(form), {
                    headers: formHeaders(headers),
                    contentType: FORM_CONTENT_TYPE,
                    userAgent: CFG.userAgent,
                    timeoutMs: 20000,
                    retry: false,
                });
            }
        }
    } catch (e) {
        // 只有网络层才会抛：超时、DNS、TLS。分类交给宿主，别猜 message
        const kind = ctx.http.lastError() || 'other';
        const label =
            kind === 'timeout' ? '请求超时' :
            kind === 'dns' ? '域名解析失败' :
            kind === 'tls' ? 'TLS 握手失败' :
            kind === 'connect' ? '网络不可用' : '网络请求失败';
        throw apiError('network', label + '（' + kind + '）');
    }

    let payload: Record<string, unknown> | null = null;
    if (res.json && typeof res.json === 'object') payload = res.json as Record<string, unknown>;
    return { status: res.status, payload, text: (res.body || '').slice(0, 200) };
}

const PROTOCOL_KEYWORDS = ['invalid request', '签名错误', '签名校验', '版本过低', '请升级'];
const ALREADY_KEYWORDS = ['已签到', '签到过', '重复签到'];
/** 验证码本身被判无效的措辞；命中后换参数组合再打没有意义 */
const CODE_REJECTED_KEYWORDS = ['验证码', 'captcha', 'Captcha'];

/**
 * 统一判定：成功返回 payload，失败抛分级错误。
 *
 * 注意 `code` 可能是字符串 `"0"` 也可能是数字 0，官方两种都发过。
 */
function classify(res: RawResponse): Record<string, unknown> {
    const { status, payload, text } = res;
    if (status === 401 || status === 402) {
        throw apiError('auth', '登录已失效：同一账号在官方 App 登录会顶掉这里的凭证，需要重新短信登录', status);
    }
    if (status >= 400) {
        throw apiError('api', 'HTTP ' + status, status);
    }
    if (!payload) {
        throw apiError('api', '响应不是 JSON：' + text.slice(0, 80), status);
    }
    const msg = str(payload.msg) || str(payload.message) || text;
    const lower = msg.toLowerCase();
    for (const key of PROTOCOL_KEYWORDS) {
        if (lower.indexOf(key.toLowerCase()) >= 0) {
            throw apiError('protocol', '疑似协议改版：' + msg.slice(0, 80), status);
        }
    }
    const code = payload.code;
    if (payload.ok === true || code === 0 || code === '0') return payload;
    throw apiError('api', msg.slice(0, 120) || '接口返回失败', status);
}

async function call(
    method: 'GET' | 'POST',
    url: string,
    opts: {
        params?: Record<string, string>;
        form?: Record<string, string>;
        headers?: Record<string, string>;
    },
): Promise<Record<string, unknown>> {
    return classify(await send(method, url, opts));
}

// ---------------------------------------------------------------------------
// 登录：短信验证码
// ---------------------------------------------------------------------------

function smsCommon(phone: string, device: string): Record<string, string> {
    return {
        deviceType: CFG.deviceModel,
        deviceId: device,
        deviceName: CFG.deviceModel,
        versionCode: '1',
        appId: CFG.appIdLaohu,
        deviceSys: CFG.deviceSys,
        cellphone: phone,
        deviceModel: CFG.deviceModel,
        sdkVersion: CFG.sdkVersion,
        bid: CFG.bid,
        channelId: CFG.channelId,
    };
}

export async function sendCaptcha(phone: string, device: string): Promise<void> {
    const params: Record<string, string> = {
        ...smsCommon(phone, device),
        type: '16',
        t: nowSec(),
        areaCodeId: CFG.areaCodeId,
    };
    params.sign = signParams(params);
    await call('POST', LAOHU + EP.sendCaptcha, { form: params });
}

export async function checkCaptcha(phone: string, code: string, device: string): Promise<void> {
    const params: Record<string, string> = {
        ...smsCommon(phone, device),
        t: nowSec(),
        captcha: code,
    };
    params.sign = signParams(params);
    await call('POST', LAOHU + EP.checkCaptcha, { form: params });
}

function loginParams(
    phone: string,
    code: string,
    device: string,
    mode: 'v1' | 'plain' | 'cloud' | 'notype',
): Record<string, string> {
    const secret = mode === 'cloud' ? CFG.cloudSecret : CFG.secret;
    const plaintext = mode === 'plain';
    const params: Record<string, string> = {
        deviceType: CFG.deviceModel,
        idfa: '',
        sign: '',
        adm: '',
        type: '16',
        deviceId: device,
        version: '1',
        deviceName: CFG.deviceModel,
        mac: '',
        t: String(Date.now()),
        areaCodeId: CFG.areaCodeId,
        captcha: aesEcbBase64(code, secret),
        appId: CFG.appIdLaohu,
        deviceSys: CFG.deviceSys,
        cellphone: plaintext ? phone : aesEcbBase64(phone, secret),
        deviceModel: CFG.deviceModel,
        sdkVersion: CFG.sdkVersion,
        bid: CFG.bid,
        channelId: CFG.channelId,
    };
    if (mode === 'notype') delete params.type;
    params.sign = signParams(params);
    return params;
}

/**
 * 短信换老虎 token。
 *
 * 官方对这个端点的加密口径改过不止一次，所以按「从严格到宽松」试四种组合，
 * 命中即停。原实现每组之间 sleep 1 秒，这里没有定时器（QuickJS 无 setTimeout），
 * 只能连发——因此**只在前面几种失败时才继续**，正常情况下第一组就返回，
 * 不会真的连打四次。
 */
export async function smsLogin(
    phone: string,
    code: string,
    device: string,
): Promise<{ token: string; userId: string; variant: string }> {
    const modes: Array<{ mode: 'v1' | 'plain' | 'cloud' | 'notype'; label: string }> = [
        { mode: 'v1', label: 'V1' },
        { mode: 'plain', label: 'V2-明文手机号' },
        { mode: 'cloud', label: 'V3-云SDK密钥' },
        { mode: 'notype', label: 'V4-无type' },
    ];
    const reasons: string[] = [];
    for (const item of modes) {
        const res = await send('POST', LAOHU + EP.smsLogin, { form: loginParams(phone, code, device, item.mode) });
        const payload = res.payload || {};
        const result = obj(payload.result);
        const token = result ? str(result.token) : '';
        const userId = result ? result.userId : null;
        if (token && userId != null && String(userId) !== '') {
            return { token, userId: String(userId), variant: item.label };
        }
        // 服务端两种字段名都发过（msg / message）。只读 msg 会把错误渲染成
        // 一整段原始 JSON，排查时看不出到底是哪一组变体、什么原因。
        const reason = str(payload.msg) || str(payload.message) || res.text.slice(0, 60) || String(res.status);
        reasons.push(item.label + '：' + reason);
        // 验证码本身被判无效时，换参数组合再打多少次都是同一条结果，
        // 只会白白多打三次请求（有风控风险），所以到此为止。
        if (CODE_REJECTED_KEYWORDS.some((k) => reason.indexOf(k) >= 0)) break;
    }
    throw apiError('api', '短信登录未成功（' + reasons.join('；') + '）');
}

export async function ucLogin(
    tigerToken: string,
    tigerUserId: string,
    device: string,
): Promise<{ accessToken: string; refreshToken: string; uid: string }> {
    const headers: Record<string, string> = {
        ...baseHeaders(),
        deviceId: device,
        Authorization: '',
        appVersion: CFG.appVersion,
        uid: '0',
        'debug-uid': '3',
        ds: makeDs(CFG.appVersion),
    };
    const payload = await call('POST', BBS + EP.ucLoginV2, {
        form: { token: tigerToken, userIdentity: tigerUserId, appId: CFG.appIdUserCenter },
        headers,
    });
    const data = obj(payload.data);
    const accessToken = data ? str(data.accessToken) : '';
    if (!accessToken) throw apiError('api', '用户中心未返回 accessToken');
    // uid 是后续所有业务请求的必需头，绝不能留空。
    // 服务端字段名各版本用过 uid / userId，再不行就退回短信登录拿到的 userIdentity，
    // 三者都拿不到才报错——比「登录成功却显示未登录」好排查得多。
    const uid = (data ? str(data.uid) || str(data.userId) : '') || tigerUserId;
    if (!uid) throw apiError('api', '用户中心未返回 uid，无法继续（响应里没有 uid/userId）');
    return {
        accessToken,
        refreshToken: data ? str(data.refreshToken) : '',
        uid,
    };
}

export interface GameRole {
    roleId: string;
    roleName: string;
    serverId: string;
}

export async function getGameRoles(creds: ApiCreds): Promise<GameRole[]> {
    const payload = await call('GET', BBS + EP.getGameRoles, {
        params: { gameId: CFG.gameId },
        headers: authHeaders(creds),
    });
    const data = payload.data;
    const roles = Array.isArray(data) ? data : (obj(data) && Array.isArray(obj(data)!.roles) ? obj(data)!.roles as unknown[] : []);
    const out: GameRole[] = [];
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

// ---------------------------------------------------------------------------
// 角色快照
// ---------------------------------------------------------------------------

export interface Snapshot {
    stamina: number;
    staminaMax: number | null;
    city: number;
    cityMax: number | null;
    /** 上限是接口给的还是按大亨等级推算的 */
    cityMaxEstimated: boolean;
    activity: number;
    /** 周本剩余次数：存档字段，官方未同步时整键缺失，用 null 表示「不知道」 */
    weekly: number | null;
    roleName: string;
    tycoonLevel: number;
}

/** 都市活力上限的兜底：接口缺字段时按大亨等级推算（原工具同一张表） */
function cityMaxByLevel(level: number): number {
    if (level >= 23) return 700;
    if (level >= 16) return 500;
    if (level >= 10) return 350;
    if (level >= 5) return 200;
    return 100;
}

export async function roleHome(creds: ApiCreds, roleId: string): Promise<Snapshot> {
    const payload = await call('GET', BBS + EP.roleHome, {
        params: { roleId },
        headers: authHeaders(creds),
    });
    const data = obj(payload.data);
    if (!data) throw apiError('api', '角色数据为空：请确认角色 ID 属于异环');

    const tycoonLevel = num(data.tycoonLevel, 0);
    const staminaMaxRaw = data.staminaMaxValue;
    const cityMaxRaw = data.citystaminaMaxValue;
    const cityMax = cityMaxRaw == null ? cityMaxByLevel(tycoonLevel) : num(cityMaxRaw, 0);
    const weeklyRaw = data.weekcopiesremainCnt;

    return {
        stamina: num(data.staminaValue, 0),
        staminaMax: staminaMaxRaw == null ? null : num(staminaMaxRaw, 0),
        city: num(data.citystaminaValue, 0),
        cityMax: cityMax,
        cityMaxEstimated: cityMaxRaw == null,
        activity: num(data.dayvalue, 0),
        weekly: weeklyRaw == null ? null : num(weeklyRaw, 0),
        roleName: str(data.rolename),
        tycoonLevel,
    };
}

// ---------------------------------------------------------------------------
// 签到
// ---------------------------------------------------------------------------

export interface SignState {
    todaySign: boolean;
    days: number;
    day: number;
    month: number;
    reSignCnt: number;
}

export async function signState(creds: ApiCreds): Promise<SignState> {
    const payload = await call('GET', BBS + EP.signState, {
        params: { gameId: CFG.gameId },
        headers: authHeaders(creds),
    });
    const data = obj(payload.data) || {};
    return {
        todaySign: data.todaySign === true,
        days: num(data.days, 0),
        day: num(data.day, 0),
        month: num(data.month, 0),
        reSignCnt: num(data.reSignCnt, 0),
    };
}

export interface ResignInfo {
    coin: number;
    cost: number;
    resignCnt: number;
    resignLimit: number;
    todaySign: boolean;
}

export async function resignInfo(creds: ApiCreds): Promise<ResignInfo> {
    const payload = await call('GET', BBS + EP.resignInfo, {
        params: { gameId: CFG.gameId },
        headers: authHeaders(creds),
    });
    const data = obj(payload.data) || {};
    return {
        coin: num(data.coin, 0),
        cost: num(data.cost, 0),
        resignCnt: num(data.resignCnt, 0),
        resignLimit: num(data.resignLimit, 0),
        todaySign: data.todaySign === true,
    };
}

export interface SignReward {
    name: string;
    num: number;
}

/** 30 天奖励表：rewards[days] 是「今天可领」，已签则是 rewards[days-1] */
export async function signRewards(creds: ApiCreds, roleId: string): Promise<SignReward[]> {
    const payload = await call('GET', BBS + EP.signRewards, {
        params: { gameId: CFG.gameId, roleId },
        headers: authHeaders(creds),
    });
    const out: SignReward[] = [];
    for (const raw of list(payload.data)) {
        const item = obj(raw);
        if (!item) continue;
        out.push({ name: str(item.name), num: num(item.num, 0) });
    }
    return out;
}

export interface SignResult {
    result: 'success' | 'already';
    message: string;
}

export async function signGame(creds: ApiCreds, roleId: string): Promise<SignResult> {
    if (!roleId) throw apiError('api', '缺少角色 ID，无法签到');
    const res = await send('POST', BBS + EP.signGame, {
        form: { roleId, gameId: CFG.gameId },
        headers: authHeaders(creds),
    });
    if (res.status === 401 || res.status === 402) {
        throw apiError('auth', '凭证已失效，需重新短信登录', res.status);
    }
    const payload = res.payload || {};
    const msg = str(payload.msg) || str(payload.message) || res.text;
    const code = payload.code;
    if (code === 0 || code === '0' || payload.ok === true) {
        return { result: 'success', message: msg || '签到成功' };
    }
    for (const key of ALREADY_KEYWORDS) {
        if (msg.indexOf(key) >= 0) return { result: 'already', message: msg };
    }
    for (const key of PROTOCOL_KEYWORDS) {
        if (msg.toLowerCase().indexOf(key.toLowerCase()) >= 0) {
            throw apiError('protocol', '疑似协议改版：' + msg.slice(0, 80), res.status);
        }
    }
    throw apiError('api', msg.slice(0, 120) || '签到失败', res.status);
}

/**
 * 触发游戏服侧的角色联动 —— 这一步才让「待发放」的签到奖励真正进游戏邮箱。
 *
 * 原工具实测结论：只调 sign 时社区侧有记录，但游戏邮箱一直空；补调
 * autoBindGameRole 后奖励立刻到账。它不消耗任何资源，可以重复调用，所以
 * 签到成功、以及「今日已签但邮箱没收到」时都值得补一次。
 */
export async function autoBindRole(creds: ApiCreds, roleId: string): Promise<void> {
    if (!roleId) throw apiError('api', '缺少角色 ID，无法投递');
    await call('POST', BBS + EP.autoBindRole, {
        form: { gameId: CFG.gameId, roleId },
        headers: authHeaders(creds),
    });
}

/** 今天这条奖励的文案；判断依据是「今日是否已签」而非服务端字段 */
export function rewardOf(rewards: SignReward[], state: SignState): string {
    if (!rewards.length) return '';
    const index = state.todaySign ? state.days - 1 : state.days;
    if (index < 0 || index >= rewards.length) return '';
    const item = rewards[index];
    if (!item.name) return '';
    return item.name + ' ×' + item.num;
}
