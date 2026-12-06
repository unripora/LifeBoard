// 异环 JS 插件 —— 契约实现
//
// 宿主通过模块导出调用本插件：
//   login / logout / authState / fetch / health / detailUi / headerUi / onAction
//
// ## 这个插件的三个「不」
//
// 1. **不猜历史**：异环接口只给当前角色快照，回补过去的日期一律返回 empty
//    （「确定没有这天的记录」），而不是拿今天的数字冒充历史；
// 2. **不偷偷签到**：自动签到默认关闭。打开后仍然先查服务端 `todaySign`，
//    已签就只补投递、不发写请求；
// 3. **不把凭证写进文件**：token / uid / 设备号进 ctx.credentials（宿主加密），
//    ctx.files 只放设备号、设置和展示用缓存——那些不是秘密。
//
// ## 状态放在哪
//
// 模块变量只做「本轮登录」的中间态（pendingLogin）与代数（sessionEpoch），
// 随时可能被宿主卸载，所以任何跨调用的东西都必须落盘：见 loadCache /
// loadSettings / deviceId。

/// <reference path="../types/index.d.ts" />

import type {
    ActionResult,
    AuthState,
    FetchResult,
    HeaderCard,
    LoginOptions,
    LoginResult,
    LoginIntent,
    PluginHealth,
    PluginMetric,
    UiNode,
} from '../types/plugin-contract.js';

import {
    apiError,
    asApiError,
    autoBindRole,
    getGameRoles,
    resignInfo,
    rewardOf,
    roleHome,
    sendCaptcha,
    signGame,
    signRewards,
    signState,
    smsLogin,
    ucLogin,
} from './api.js';
import type { ApiCreds, ResignInfo, SignState, Snapshot } from './api.js';
import { buildDetail } from './ui.js';
import type { MetricView, NteView, SignView } from './ui.js';
import { maskPhone, todayString } from './util.js';

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------

const SLOT_PHONE = 'phone';
const SLOT_TOKEN = 'token';
const SLOT_UID = 'uid';
const SLOT_DEVICE = 'device';
const SLOT_ROLE = 'role';

const FILE_SETTINGS = 'settings.json';
const FILE_CACHE = 'cache.json';
const FILE_DEVICE = 'device.json';

/**
 * 判定「这次失败是不是验证码本身的问题」。
 *
 * 官方措辞变过几次（验证码错误 / 已经过期 / 信息验证失败），用宽松匹配；
 * 不能把网络错、404、签名错也算进来——那会把用户钉在输码页反复重试。
 */
const CODE_ISSUE_PATTERN = /验证码|captcha/i;

/** 重发冷却：服务端对同一号码发码有频率限制，太快重发只会更失败 */
const RESEND_COOLDOWN_MS = 60_000;

const METRIC_STAMINA = 'NTE_STAMINA';
const METRIC_CITY = 'NTE_CITY_STAMINA';
const METRIC_ACTIVITY = 'NTE_ACTIVITY';
const METRIC_WEEKLY = 'NTE_WEEKLY_COPIES';
const METRIC_SIGN_DAYS = 'NTE_SIGN_DAYS';

const ACTIVITY_MAX = 100;
/** 补签每月上限，官方 H5 前端常量；接口只在 resign_info 里给 resignLimit */
const DEFAULT_RESIGN_LIMIT = 3;

// ---------------------------------------------------------------------------
// 中间态（只在内存里）
// ---------------------------------------------------------------------------

interface PendingLogin {
    phone: string;
    device: string;
    sentAt: number;
}

let pendingLogin: PendingLogin | null = null;
/** 每次 logout 递增：在途的登录流程回来时发现代数变了就不许写凭据 */
let sessionEpoch = 0;

// ---------------------------------------------------------------------------
// 日志（唯一出口；失败不能影响业务）
// ---------------------------------------------------------------------------

function log(level: 'd' | 'i' | 'w' | 'e', message: string): void {
    try {
        if (level === 'd') ctx.log.d('nte', message);
        else if (level === 'i') ctx.log.i('nte', message);
        else if (level === 'w') ctx.log.w('nte', message);
        else ctx.log.e('nte', message);
    } catch {
        // 日志是诊断手段，不该成为新的故障源
    }
}

function messageOf(e: unknown): string {
    const err = asApiError(e);
    if (err) return err.message;
    if (e && typeof e === 'object' && 'message' in e) {
        const m = (e as { message: unknown }).message;
        if (typeof m === 'string' && m) return m;
    }
    return String(e);
}

// ---------------------------------------------------------------------------
// 本地存储
// ---------------------------------------------------------------------------

interface Settings {
    autoSign: boolean;
}

interface Cache {
    at: number;
    roleName: string;
    stamina: MetricView | null;
    city: MetricView | null;
    activity: MetricView | null;
    weekly: number | null;
    sign: SignView | null;
    /** 服务端判过 402：凭证已被官方 App 顶掉 */
    rejected: boolean;
    /** 上一次失败的类型，用于 health 分级 */
    problem: string;
    lastError: string;
    note: string;
    /** 本地幂等键：今天是不是已经由本插件提交过签到 */
    lastSignDate: string;
    /**
     * 签到成功后的「待补投递」时间戳（毫秒）；0 表示没有待办。
     *
     * 官方 autoBindGameRole 返回 code=0 只代表请求被接受，不代表游戏服的
     * 「待发放」记录已经落成——原工具实测同秒投递经常不进邮箱，才加了
     * 30 秒延迟补投。QuickJS 没有 setTimeout，这里改用「下一次宿主调用时补」，
     * 配合 DELIVERY_RETRY_DELAY_MS 冷却，效果等价于「过一会儿自动补一次」。
     */
    pendingDeliveryAt: number;
}

function readJson<T>(path: string): T | null {
    try {
        const text = ctx.files.read(path);
        if (!text) return null;
        return JSON.parse(text) as T;
    } catch (e) {
        log('w', '读取 ' + path + ' 失败：' + messageOf(e));
        return null;
    }
}

function writeJson(path: string, value: unknown): void {
    try {
        ctx.files.write(path, JSON.stringify(value));
    } catch (e) {
        log('w', '写入 ' + path + ' 失败：' + messageOf(e));
    }
}

function emptyCache(): Cache {
    return {
        at: 0,
        roleName: '',
        stamina: null,
        city: null,
        activity: null,
        weekly: null,
        sign: null,
        rejected: false,
        problem: '',
        lastError: '',
        note: '',
        lastSignDate: '',
        pendingDeliveryAt: 0,
    };
}

function loadCache(): Cache {
    const raw = readJson<Partial<Cache>>(FILE_CACHE);
    if (!raw) return emptyCache();
    return { ...emptyCache(), ...raw };
}

/**
 * 签到后至少隔这么久才自动补投。
 *
 * 原工具在 v1.1.3 加了「30 秒后再补一次」，因为同秒投递会早于游戏服
 * 「待发放」记录落成。QuickJS 没有 setTimeout，这里改成由宿主的下一次
 * 调用触发，15 秒只是冷却下限；实际触发时机是用户打开页面或每日采集。
 */
const DELIVERY_RETRY_DELAY_MS = 15_000;

function queueDelivery(): void {
    const cache = loadCache();
    cache.pendingDeliveryAt = Date.now();
    writeJson(FILE_CACHE, cache);
    log('i', '已登记签到后的补投递，稍后会自动重试一次');
}

function clearPendingDelivery(): void {
    const cache = loadCache();
    if (!cache.pendingDeliveryAt) return;
    cache.pendingDeliveryAt = 0;
    writeJson(FILE_CACHE, cache);
}

/**
 * 宿主下一次调用插件时补投一次（幂等、不消耗资源）。
 *
 * 触发点：detailUi（用户点进插件页）、fetch（每日采集）、refresh 动作。
 * 先清标记再发请求：无论成功失败都只补一次，不会在每次渲染时反复请求。
 */
async function flushPendingDelivery(creds: Creds): Promise<void> {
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
        cache.note = '签到奖励已自动补投；完全退出游戏再进才能看到邮件';
        log('i', '延迟补投递完成（距签到 ' + Math.round(elapsed / 1000) + ' 秒）');
    } catch (e) {
        log('w', '延迟补投递失败：' + messageOf(e));
        cache.note = '自动补投未成功，请点「补投递」再试一次';
    }
    writeJson(FILE_CACHE, cache);
}

function loadSettings(): Settings {
    const raw = readJson<Partial<Settings>>(FILE_SETTINGS);
    return { autoSign: raw ? raw.autoSign === true : false };
}

function saveSettings(settings: Settings): void {
    writeJson(FILE_SETTINGS, settings);
}

/**
 * 设备号：首次生成后落盘复用。
 *
 * 原 Python 实现每次登录都新生成一个 uuid4；这里改成「一台机器一个设备号」，
 * 更接近真实客户端的行为（设备号本来就不该天天变），也避免同一个账号登录几次
 * 就在服务端留下好几台「新设备」。
 */
function deviceId(): string {
    const saved = readJson<{ id?: string }>(FILE_DEVICE);
    if (saved && saved.id) return saved.id;
    const bytes = ctx.crypto.randomBytes(16);
    let id = '';
    for (let i = 0; i < bytes.length; i++) {
        const h = (bytes[i] & 0xff).toString(16);
        id += h.length === 1 ? '0' + h : h;
    }
    writeJson(FILE_DEVICE, { id });
    return id;
}

// ---------------------------------------------------------------------------
// 凭据
// ---------------------------------------------------------------------------

interface Creds {
    phone: string;
    token: string;
    uid: string;
    device: string;
    role: string;
}

function loadCreds(): Creds | null {
    try {
        const token = ctx.credentials.get(SLOT_TOKEN);
        const uid = ctx.credentials.get(SLOT_UID);
        if (!token || !uid) return null;
        return {
            phone: ctx.credentials.get(SLOT_PHONE) || '',
            token,
            uid,
            device: ctx.credentials.get(SLOT_DEVICE) || deviceId(),
            role: ctx.credentials.get(SLOT_ROLE) || '',
        };
    } catch (e) {
        log('e', '读取凭据失败：' + messageOf(e));
        return null;
    }
}

function saveCreds(creds: Creds): void {
    ctx.credentials.put(SLOT_PHONE, creds.phone);
    ctx.credentials.put(SLOT_TOKEN, creds.token);
    ctx.credentials.put(SLOT_UID, creds.uid);
    ctx.credentials.put(SLOT_DEVICE, creds.device);
    ctx.credentials.put(SLOT_ROLE, creds.role);
}

function apiCreds(creds: Creds): ApiCreds {
    return { token: creds.token, uid: creds.uid, device: creds.device, role: creds.role };
}

function isAuthError(e: unknown): boolean {
    const err = asApiError(e);
    return !!err && err.kind === 'auth';
}

/** 服务端判 402 时把状态落盘：否则插件重启后 authState 还会说「已登录」 */
function markRejected(message: string): void {
    const cache = loadCache();
    cache.rejected = true;
    cache.problem = 'auth';
    cache.lastError = message;
    writeJson(FILE_CACHE, cache);
}

function markProblem(problem: string, message: string): void {
    const cache = loadCache();
    cache.problem = problem;
    cache.lastError = message;
    writeJson(FILE_CACHE, cache);
}

// ---------------------------------------------------------------------------
// 采集
// ---------------------------------------------------------------------------

/** 角色 ID 可能还没存（登录时没取到）：这里补一次，并存回凭据 */
async function ensureRole(creds: Creds): Promise<string> {
    if (creds.role) return creds.role;
    const roles = await getGameRoles(apiCreds(creds));
    if (!roles.length) {
        throw apiError('api', '这个账号下没有异环角色：确认已在游戏里创建角色，或稍后重试');
    }
    const first = roles[0];
    creds.role = first.roleId;
    saveCreds(creds);
    const cache = loadCache();
    if (first.roleName) {
        cache.roleName = first.roleName;
        writeJson(FILE_CACHE, cache);
    }
    log('i', '补取到角色 ' + first.roleId + '（' + (first.roleName || '未命名') + '）');
    return first.roleId;
}

interface Collected {
    snap: Snapshot;
    state: SignState | null;
    resign: ResignInfo | null;
    reward: string;
}

async function collect(creds: Creds, withRewards: boolean): Promise<Collected> {
    const role = await ensureRole(creds);
    const ac = apiCreds(creds);
    const snap = await roleHome(ac, role);

    // 签到状态与补签额度都是「锦上添花」：失败不该让整次采集变成没数据，
    // 但 402 必须往上抛——那是全局登录失效。
    let state: SignState | null = null;
    let resign: ResignInfo | null = null;
    try {
        state = await signState(ac);
    } catch (e) {
        if (isAuthError(e)) throw e;
        log('w', '签到状态查询失败：' + messageOf(e));
    }
    try {
        resign = await resignInfo(ac);
    } catch (e) {
        if (isAuthError(e)) throw e;
        log('w', '补签信息查询失败：' + messageOf(e));
    }
    let reward = '';
    if (withRewards && state) {
        try {
            reward = rewardOf(await signRewards(ac, role), state);
        } catch (e) {
            log('w', '奖励表查询失败：' + messageOf(e));
        }
    }
    return { snap, state, resign, reward };
}

/** 把一次采集写进展示缓存，并清掉之前的失败标记 */
function commit(creds: Creds, data: Collected, note?: string): void {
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
            reward: data.reward || (cache.sign ? cache.sign.reward : ''),
        };
    }
    cache.rejected = false;
    cache.problem = '';
    cache.lastError = '';
    if (note) cache.note = note;
    writeJson(FILE_CACHE, cache);
    log('i', '采集完成：' + (cache.roleName || creds.phone || '异环角色') + ' 活跃度 ' + data.snap.activity);
}

function toMetrics(data: Collected): PluginMetric[] {
    const out: PluginMetric[] = [];
    out.push({ metricKey: METRIC_STAMINA, value: data.snap.stamina });
    out.push({ metricKey: METRIC_CITY, value: data.snap.city });
    out.push({ metricKey: METRIC_ACTIVITY, value: data.snap.activity });
    if (data.snap.weekly != null) out.push({ metricKey: METRIC_WEEKLY, value: data.snap.weekly });
    if (data.state) out.push({ metricKey: METRIC_SIGN_DAYS, value: data.state.days });
    return out;
}

function fetchFailure(e: unknown): FetchResult {
    const err = asApiError(e);
    if (!err) {
        const message = messageOf(e);
        markProblem('unknown', message);
        return { status: 'failure', message };
    }
    if (err.kind === 'auth') {
        markRejected(err.message);
        return { status: 'authRequired', message: err.message };
    }
    if (err.kind === 'network') {
        return { status: 'temporary', message: err.message, retryAfterSeconds: 120 };
    }
    if (err.kind === 'protocol') {
        markProblem('protocol', err.message);
        return { status: 'failure', message: err.message };
    }
    // 5xx 是服务端抽风，值得重试；4xx / 业务码是我们自己的问题，重试没用
    if (err.status && err.status >= 500) {
        return { status: 'temporary', message: err.message, retryAfterSeconds: 300 };
    }
    markProblem('api', err.message);
    return { status: 'failure', message: err.message };
}

// ---------------------------------------------------------------------------
// 契约：采集
// ---------------------------------------------------------------------------

export async function fetch(date: string): Promise<FetchResult> {
    const creds = loadCreds();
    if (!creds) {
        return { status: 'authRequired', message: '未登录：点「登录」，用手机号 + 短信验证码授权异环账号' };
    }
    const today = todayString();
    if (date && date !== today) {
        // 异环没有历史接口。这里必须报 empty（确定没有），不能报临时故障，
        // 否则用户会以为「等一会儿就能补上」。
        return { status: 'empty', reason: '异环只提供当前角色快照，' + date + ' 没有可采集的历史数据' };
    }

    try {
        // 上次签到欠下的补投递（若已过冷却）先做掉，再做今天的采集
        await flushPendingDelivery(creds);
        const settings = loadSettings();
        let data = await collect(creds, false);

        // ---------- 自动签到（默认关闭） ----------
        if (settings.autoSign && data.state && !data.state.todaySign) {
            const cache = loadCache();
            if (cache.lastSignDate === today) {
                log('i', '今天已由本插件提交过签到，跳过自动签到');
            } else {
                const result = await signGame(apiCreds(creds), await ensureRole(creds));
                log('i', '自动签到：' + result.result + '（' + result.message + '）');
                try {
                    await autoBindRole(apiCreds(creds), await ensureRole(creds));
                } catch (e) {
                    log('w', '自动投递失败：' + messageOf(e));
                }
                const fresh = loadCache();
                fresh.lastSignDate = today;
                writeJson(FILE_CACHE, fresh);
                // 无论首次投递返回什么，都登记一次延迟补投：code=0 不代表真到账
                queueDelivery();
                // 签到成功后累计天数变了，重新读一次状态，避免缓存里显示旧天数
                data = await collect(creds, false);
            }
        }

        commit(creds, data);
        return toMetrics(data);
    } catch (e) {
        log('e', '采集失败：' + messageOf(e));
        return fetchFailure(e);
    }
}

// ---------------------------------------------------------------------------
// 契约：登录（手机号 + 短信验证码）
// ---------------------------------------------------------------------------

function needPhone(hint: string): LoginResult {
    return {
        type: 'needInput',
        prompt: '输入异环账号绑定的手机号，会收到一条短信验证码',
        fields: [
            {
                name: SLOT_PHONE,
                displayName: '手机号',
                secret: false,
                hint: hint || '11 位大陆手机号',
            },
        ],
    };
}

function needCode(pending: PendingLogin, prompt?: string): LoginResult {
    const elapsed = Math.floor((Date.now() - pending.sentAt) / 1000);
    const left = Math.max(0, 600 - elapsed);
    return {
        type: 'needInput',
        prompt: prompt || '验证码已发送至 ' + maskPhone(pending.phone) + '（会话剩余 ' + Math.ceil(left / 60) + ' 分钟）',
        fields: [
            {
                name: 'code',
                displayName: '短信验证码',
                secret: false,
                hint: '4–8 位数字',
            },
        ],
    };
}

function digits(value: string | undefined): string {
    return String(value || '').replace(/\D/g, '');
}

export async function login(
    inputs?: Record<string, string>,
    options?: LoginOptions,
): Promise<LoginResult> {
    const form = inputs || {};
    const intent = options && options.intent ? (String(options.intent).toLowerCase() as LoginIntent) : undefined;
    const epoch = sessionEpoch;

    try {
        if (intent === 'abandon') {
            pendingLogin = null;
            return { type: 'success' };
        }
        if (intent === 'restart') {
            pendingLogin = null;
            return needPhone('');
        }
        if (intent === 'open') {
            return pendingLogin ? needCode(pendingLogin) : needPhone('');
        }
        if (intent === 'submit' && pendingLogin && !form[SLOT_PHONE] && !form.code) {
            // 用户点了提交但什么都没填：等同于「重新开始」
            pendingLogin = null;
            return needPhone('');
        }

        if (!pendingLogin) {
            const phone = digits(form[SLOT_PHONE] || form.account);
            if (!phone) return needPhone('');
            if (!/^1[3-9]\d{9}$/.test(phone)) {
                return { type: 'failure', message: '手机号格式不对：请输入 11 位大陆手机号' };
            }
            const device = deviceId();
            await sendCaptcha(phone, device);
            pendingLogin = { phone, device, sentAt: Date.now() };
            log('i', '验证码已发送至 ' + maskPhone(phone));
            return needCode(pendingLogin);
        }

        const pending = pendingLogin;
        const code = digits(form.code || form.otp || form.captcha);
        if (!code) {
            if (!form[SLOT_PHONE]) {
                // 完全空表单 = 用户想换手机号
                pendingLogin = null;
                return needPhone('');
            }
            return needCode(pending);
        }
        if (!/^\d{4,8}$/.test(code)) {
            return { type: 'failure', message: '验证码应为 4–8 位数字' };
        }

        // 不再调 checkPhoneCaptchaWithOutLogin 做「预热」。
        // 这个端点会把验证码判一次，而它的结论既不权威、还可能让验证码提前失效：
        // 真机上出现过「预校验通过后 smsLogin 四组全败、只报最后那组的 BAD_REQUEST」。
        // 权威判定只在 smsLogin，多打这一枪只会让排查变难。
        const tiger = await smsLogin(pending.phone, code, pending.device);
        log('i', '短信登录命中 ' + tiger.variant);

        // 换令牌失败与「验证码」无关，必须把阶段写进消息里：
        // 否则用户只能看到一句 HTTP 错误码，分不清是码错了还是接口不通。
        let uc;
        try {
            uc = await ucLogin(tiger.token, tiger.userId, pending.device);
        } catch (e) {
            throw apiError('api', '短信已验证，但用户中心换令牌失败：' + messageOf(e));
        }
        if (!uc.accessToken) return { type: 'failure', message: '登录未拿到访问令牌，请稍后重试' };

        let role = '';
        try {
            const roles = await getGameRoles({ token: uc.accessToken, uid: uc.uid, device: pending.device, role: '' });
            if (roles.length) role = roles[0].roleId;
            else log('w', '账号下没有取到异环角色，稍后采集时会重试');
        } catch (e) {
            log('w', '取角色失败（稍后重试）：' + messageOf(e));
        }

        if (epoch !== sessionEpoch) return { type: 'failure', message: '登录已取消' };

        saveCreds({
            phone: maskPhone(pending.phone),
            token: uc.accessToken,
            uid: uc.uid,
            device: pending.device,
            role,
        });
        // 写进去必须能读回来。这里曾经漏了这一步：uid 被 `str()` 吞成空串时
        // 登录照样报 success，宿主随即读不出登录态，界面表现为「输完验证码就退出、
        // 显示未登录」，而日志里只有一句「登录成功」，完全看不出哪儿断了。
        const saved = loadCreds();
        if (!saved) {
            const tokenOk = !!ctx.credentials.get(SLOT_TOKEN);
            const uidOk = !!ctx.credentials.get(SLOT_UID);
            log('e', '凭证写入后读不回：token=' + (tokenOk ? '有' : '空') + '，uid=' + (uidOk ? '有' : '空'));
            pendingLogin = null;
            return {
                type: 'failure',
                message: '登录成功，但凭证没能保存（token ' + (tokenOk ? '正常' : '为空') +
                    '、uid ' + (uidOk ? '正常' : '为空') + '）。请重试；若反复出现，是宿主存储异常。',
            };
        }

        pendingLogin = null;

        const cache = emptyCache();
        cache.note = '登录成功，正在采集第一份数据';
        writeJson(FILE_CACHE, cache);
        log('i', '登录成功 uid=' + uc.uid.slice(0, 4) + '***，角色=' + (role || '待补取') +
            '，token 长度=' + uc.accessToken.length);
        return { type: 'success' };
    } catch (e) {
        const err = asApiError(e);
        // 只有「验证码本身有问题」才留在输入验证码这一步，并且顺手重发一条新码。
        //
        // 这里曾经把所有 api 错误都当成验证码错：结果后面取令牌 / 取角色失败时，
        // 界面仍然提示「可直接重新输入验证码」，用户反复输同一个已经失效的码，
        // 真正的原因（比如接口 404）被彻底盖住。判错对象的代价是排查时间。
        if (err && err.kind === 'api' && pendingLogin && CODE_ISSUE_PATTERN.test(err.message)) {
            const elapsed = Date.now() - pendingLogin.sentAt;
            if (elapsed < RESEND_COOLDOWN_MS) {
                const wait = Math.ceil((RESEND_COOLDOWN_MS - elapsed) / 1000);
                log('w', '验证码未通过，冷却中：还需 ' + wait + ' 秒');
                return needCode(pendingLogin, '这个验证码没通过（' + err.message + '），' + wait + ' 秒后再提交会重发新码');
            }
            try {
                await sendCaptcha(pendingLogin.phone, pendingLogin.device);
                pendingLogin = { phone: pendingLogin.phone, device: pendingLogin.device, sentAt: Date.now() };
                log('i', '验证码已重发至 ' + maskPhone(pendingLogin.phone));
                return needCode(pendingLogin, '原验证码已失效（' + err.message + '），已重新发送新验证码');
            } catch (resendError) {
                log('w', '重发验证码失败：' + messageOf(resendError));
                pendingLogin = null;
                return { type: 'failure', message: '验证码失效，且重发失败：' + messageOf(resendError) };
            }
        }
        pendingLogin = null;
        log('e', '登录失败：' + messageOf(e));
        return { type: 'failure', message: messageOf(e) };
    }
}

// ---------------------------------------------------------------------------
// 契约：登录态 / 登出 / 自检
// ---------------------------------------------------------------------------

export async function logout(): Promise<void> {
    sessionEpoch++;
    pendingLogin = null;
    try {
        ctx.credentials.clear();
    } catch (e) {
        log('w', '清空凭据失败：' + messageOf(e));
    }
    const settings = loadSettings();
    writeJson(FILE_CACHE, emptyCache());
    saveSettings(settings);
}

export async function authState(): Promise<AuthState> {
    try {
        const creds = loadCreds();
        if (!creds) return { state: 'loggedOut' };
        const cache = loadCache();
        if (cache.rejected) {
            return { state: 'expired', message: '凭证已被顶掉（在官方 App 登录过），请重新授权' };
        }
        return creds.phone ? { state: 'loggedIn', accountName: creds.phone } : { state: 'loggedIn' };
    } catch (e) {
        log('e', 'authState 失败：' + messageOf(e));
        return { state: 'loggedOut' };
    }
}

export async function health(): Promise<PluginHealth> {
    const creds = loadCreds();
    if (!creds) return { status: 'degraded', message: '尚未登录异环账号' };
    const cache = loadCache();
    if (cache.rejected) return { status: 'broken', message: '凭证已失效：' + (cache.lastError || '需要重新短信登录') };
    if (cache.problem === 'protocol') {
        return { status: 'broken', message: '接口疑似改版：' + cache.lastError };
    }
    if (cache.problem) return { status: 'degraded', message: cache.lastError };
    return { status: 'healthy' };
}

// ---------------------------------------------------------------------------
// 契约：界面
// ---------------------------------------------------------------------------

function viewOf(): NteView {
    const creds = loadCreds();
    const cache = loadCache();
    return {
        loggedIn: !!creds,
        accountName: creds ? creds.phone : '',
        roleName: cache.roleName,
        updatedAt: cache.at,
        stamina: cache.stamina,
        city: cache.city,
        activity: cache.activity,
        weekly: cache.weekly,
        sign: cache.sign,
        autoSign: loadSettings().autoSign,
        note: cache.note,
        error: cache.lastError,
    };
}

export async function detailUi(): Promise<UiNode[]> {
    try {
        // 用户点进插件页 = 一次天然的「过一会儿」：把签到后欠下的补投做掉。
        // 宿主在 IO 线程调用 detailUi，这里发一次幂等 POST 不会卡界面。
        const creds = loadCreds();
        if (creds) await flushPendingDelivery(creds);
        return buildDetail(viewOf());
    } catch (e) {
        log('e', 'detailUi 失败：' + messageOf(e));
        return [{ type: 'text', body: '读取本地数据失败，请重新登录或重启插件', tone: 'error' }];
    }
}

export async function headerUi(): Promise<HeaderCard[]> {
    try {
        if (!loadCreds()) return [];
        const cache = loadCache();
        if (!cache.at) return [];
        const cards: HeaderCard[] = [];
        if (cache.stamina) {
            cards.push({
                id: 'nte-stamina',
                // 顶栏卡片带 actionId 时，宿主点按会回传 onAction 并自动重读顶栏；
                // 不写 actionId 则只是跳转到插件详情页。这里要的是「点一下就刷新」。
                title: '本性像素（点击刷新）',
                icon: 'battery-3',
                value: cache.stamina.max != null ? cache.stamina.value + '/' + cache.stamina.max : String(cache.stamina.value),
                caption: '异环' + (cache.roleName ? ' · ' + cache.roleName : ''),
                actionId: 'refresh',
            });
        }
        if (cache.sign) {
            cards.push({
                id: 'nte-sign',
                title: '今日签到',
                icon: 'calendar-check',
                value: cache.sign.todaySign ? '已签' : '未签',
                caption: '累计 ' + cache.sign.days + ' 天',
                tone: cache.sign.todaySign ? 'DEFAULT' : 'WARNING',
                actionId: 'sign',
            });
        }
        return cards;
    } catch (e) {
        log('w', 'headerUi 失败：' + messageOf(e));
        return [];
    }
}

// ---------------------------------------------------------------------------
// 契约：动作
// ---------------------------------------------------------------------------

function requireCreds(): Creds {
    const creds = loadCreds();
    if (!creds) throw apiError('auth', '还没登录：先点「登录」完成短信授权');
    return creds;
}

function uiRoot(): UiNode {
    return { type: 'column', card: false, spacing: 'compact', children: buildDetail(viewOf()) };
}

async function doRefresh(): Promise<ActionResult> {
    const creds = requireCreds();
    await flushPendingDelivery(creds);
    const data = await collect(creds, true);
    commit(creds, data, '已刷新');
    return { type: 'refreshUi', root: uiRoot() };
}

async function doSign(): Promise<ActionResult> {
    const creds = requireCreds();
    const role = await ensureRole(creds);
    const ac = apiCreds(creds);

    const state = await signState(ac);
    let note: string;
    if (state.todaySign) {
        // 已签也要投递：奖励可能只写了社区侧，还没进游戏邮箱
        await autoBindRole(ac, role);
        queueDelivery();
        note = '今日已在游戏内签到（累计 ' + state.days + ' 天），已重新触发投递，稍后还会自动补一次';
    } else {
        const result = await signGame(ac, role);
        try {
            await autoBindRole(ac, role);
        } catch (e) {
            log('w', '签到成功但投递失败：' + messageOf(e));
            note = '签到成功，首次投递没成功；稍后会自动重试一次，不必手动点';
            const cache = loadCache();
            cache.lastSignDate = todayString();
            cache.note = note;
            writeJson(FILE_CACHE, cache);
            queueDelivery();
            const data = await collect(creds, true);
            commit(creds, data, note);
            return { type: 'refreshUi', root: uiRoot() };
        }
        note = result.result === 'success'
            ? '签到成功，已投递一次；稍后会自动补投，退出游戏重进可见邮件'
            : '服务端判定今日已签，已补投递';
        queueDelivery();
        const fresh = loadCache();
        fresh.lastSignDate = todayString();
        writeJson(FILE_CACHE, fresh);
    }

    const data = await collect(creds, true);
    commit(creds, data, note);
    log('i', note);
    return { type: 'refreshUi', root: uiRoot() };
}

async function doDeliver(): Promise<ActionResult> {
    const creds = requireCreds();
    const role = await ensureRole(creds);
    await autoBindRole(apiCreds(creds), role);
    // 用户已经手动补过了，撤掉待办，避免下次打开页面又自动补一次
    clearPendingDelivery();
    const cache = loadCache();
    cache.note = '已触发投递（幂等、不消耗资源）；完全退出游戏再进才能看到邮件';
    writeJson(FILE_CACHE, cache);
    log('i', '手动补投递完成');
    return { type: 'refreshUi', root: uiRoot() };
}

function doToggleAutoSign(value: string | undefined): ActionResult {
    const settings = loadSettings();
    settings.autoSign = value === 'true';
    saveSettings(settings);
    const cache = loadCache();
    cache.note = settings.autoSign
        ? '自动签到已开启：每次采集时若服务端显示未签，会自动提交一次'
        : '自动签到已关闭：只有手动点「一键签到」才会提交';
    writeJson(FILE_CACHE, cache);
    log('i', '自动签到=' + settings.autoSign);
    return { type: 'refreshUi', root: uiRoot() };
}

export async function onAction(actionId: string, value?: string): Promise<ActionResult> {
    try {
        if (actionId === 'refresh') return await doRefresh();
        if (actionId === 'sign') return await doSign();
        if (actionId === 'deliver') return await doDeliver();
        if (actionId === 'auto_sign') return doToggleAutoSign(value);
        return { type: 'noop' };
    } catch (e) {
        log('e', '动作 ' + actionId + ' 失败：' + messageOf(e));
        if (isAuthError(e)) markRejected(messageOf(e));
        return { type: 'showMessage', text: messageOf(e) };
    }
}
