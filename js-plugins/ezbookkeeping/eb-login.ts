/**
 * 登录向导：把「连接自建 ezBookkeeping」做成一段两步骤表单（地址/账号密码，必要时两步验证）。
 *
 * 保存前先验证 `/systems/version.json`，避免保存了连不上的地址后每次同步都失败。
 * 凭据槽位与读取在 `eb-config.ts`，这里只负责流程与落盘。
 */

import type { LoginResult } from '../types/plugin-contract.js';
import { EbAuthError, createClient, loginTwoFactor, loginWithPassword } from './eb-api.js';
import {
    DEFAULT_TIMEZONE,
    SLOT_ACCOUNT,
    SLOT_BASE_URL,
    SLOT_EXPENSE,
    SLOT_INCOME,
    SLOT_LOGIN,
    SLOT_PASSCODE,
    SLOT_PASSWORD,
    SLOT_TIMEZONE,
    SLOT_TOKEN,
    credential,
    messageOf,
} from './eb-config.js';
import { loadState, logLine, resetState } from './eb-state.js';

/** 两步验证的临时 token 只短存于 files，5 分钟内完成，否则要求重新登录 */
const PENDING_2FA_FILE = 'pending-2fa.json';
const PENDING_2FA_TTL_MS = 5 * 60_000;

interface Pending2FA {
    token: string;
    baseUrl: string;
    timezone: string;
    at: number;
    /** 第一步填写的完整表单，验证成功后一并保存，避免用户重填默认账户/分类 */
    form: Record<string, string>;
}

function needForm(message: string): LoginResult {
    return {
        type: 'needInput',
        prompt: message || '连接自建 ezBookkeeping',
        fields: [
            {
                name: SLOT_BASE_URL,
                displayName: 'ezBookkeeping 地址',
                secret: false,
                hint: '如 http://192.168.1.10:8080（手机请填电脑/服务器的局域网地址）',
            },
            {
                name: SLOT_LOGIN,
                displayName: '账号 / 邮箱（推荐）',
                secret: false,
                hint: 'ezBookkeeping 登录账号；与密码一起使用，Token 过期可自动重新登录',
            },
            {
                name: SLOT_PASSWORD,
                displayName: '密码',
                secret: true,
                hint: '仅保存在本机凭据中；账号启用两步验证时会继续要求输入动态码',
            },
            {
                name: SLOT_TOKEN,
                displayName: 'API Token（高级，可选）',
                secret: true,
                hint: '可留空；填写后优先用 Token。ezBookkeeping 网页端不展示 Token，一般不需要填',
            },
            {
                name: SLOT_ACCOUNT,
                displayName: '默认账户（可选）',
                secret: false,
                hint: '账户名匹配不上时使用；留空则这类账单进入待重试',
            },
            {
                name: SLOT_EXPENSE,
                displayName: '默认支出分类（可选）',
                secret: false,
                hint: '分类缺失且自动创建失败时使用；留空用支出分类第一项',
            },
            {
                name: SLOT_INCOME,
                displayName: '默认收入分类（可选）',
                secret: false,
                hint: '同上，收入方向',
            },
        ],
    };
}

function needPasscode(message: string): LoginResult {
    return {
        type: 'needInput',
        prompt: message || '该账号启用了两步验证',
        fields: [
            {
                name: SLOT_PASSCODE,
                displayName: '两步验证码',
                secret: true,
                hint: '输入认证器 App 当前的 6 位动态码；也可在网页端关闭两步验证后重新登录',
            },
        ],
    };
}

function readPending(): Pending2FA | null {
    try {
        const raw = ctx.files.read(PENDING_2FA_FILE);
        if (!raw) return null;
        return JSON.parse(raw) as Pending2FA;
    } catch {
        return null;
    }
}

function clearPending(): void {
    try {
        ctx.files.write(PENDING_2FA_FILE, '');
    } catch {
        // 清不掉不影响下次登录覆盖
    }
}

/** 保存连接配置并重置目标端核对标记 */
function saveConfig(baseUrl: string, timezone: string, token: string, form: Record<string, string>): void {
    ctx.credentials.put(SLOT_BASE_URL, baseUrl);
    ctx.credentials.put(SLOT_TOKEN, token);
    ctx.credentials.put(SLOT_TIMEZONE, timezone);
    ctx.credentials.put(SLOT_LOGIN, String(form[SLOT_LOGIN] ?? credential(SLOT_LOGIN)).trim());
    ctx.credentials.put(SLOT_PASSWORD, String(form[SLOT_PASSWORD] ?? credential(SLOT_PASSWORD)));
    ctx.credentials.put(SLOT_ACCOUNT, String(form[SLOT_ACCOUNT] ?? credential(SLOT_ACCOUNT)));
    ctx.credentials.put(SLOT_EXPENSE, String(form[SLOT_EXPENSE] ?? credential(SLOT_EXPENSE)));
    ctx.credentials.put(SLOT_INCOME, String(form[SLOT_INCOME] ?? credential(SLOT_INCOME)));

    // 配置变了，旧映射仍可用（按账单 id 去重），但要从目标端重新核对一次
    const state = loadState();
    state.reconciledAt = 0;
    logLine(state, 'i', '已保存 ezBookkeeping 连接配置');
}

/** 第一步：账号密码或 Token */
async function submitCredentials(form: Record<string, string>): Promise<LoginResult> {
    const baseUrl = String(form[SLOT_BASE_URL] ?? credential(SLOT_BASE_URL)).trim();
    const token = String(form[SLOT_TOKEN] ?? credential(SLOT_TOKEN)).trim();
    const loginName = String(form[SLOT_LOGIN] ?? credential(SLOT_LOGIN)).trim();
    const password = String(form[SLOT_PASSWORD] ?? credential(SLOT_PASSWORD));
    if (!baseUrl) return needForm('地址不能为空');

    const timezone = credential(SLOT_TIMEZONE) || DEFAULT_TIMEZONE;

    // 显式填了 Token：沿用旧方式，直接校验
    if (token) {
        try {
            await createClient({ baseUrl, token, timezone }).version();
        } catch (error) {
            if (error instanceof EbAuthError) return needForm(messageOf(error));
            return needForm(`连不上 ezBookkeeping：${messageOf(error)}`);
        }
        saveConfig(baseUrl, timezone, token, form);
        return { type: 'success' };
    }

    if (!loginName || !password) {
        return needForm('请填写账号和密码，或直接填 API Token');
    }

    try {
        const result = await loginWithPassword(baseUrl, timezone, loginName, password);
        if (result.need2FA) {
            const pending: Pending2FA = {
                token: result.token,
                baseUrl,
                timezone,
                at: Date.now(),
                form,
            };
            ctx.files.write(PENDING_2FA_FILE, JSON.stringify(pending));
            return needPasscode('账号启用了两步验证，请输入动态码');
        }
        await createClient({ baseUrl, token: result.token, timezone }).version();
        saveConfig(baseUrl, timezone, result.token, form);
        clearPending();
        return { type: 'success' };
    } catch (error) {
        if (error instanceof EbAuthError) return needForm(messageOf(error));
        return needForm(`登录失败：${messageOf(error)}`);
    }
}

/** 第二步：两步验证码换正式 token */
async function submitPasscode(form: Record<string, string>): Promise<LoginResult> {
    const pending = readPending();
    if (!pending || Date.now() - pending.at > PENDING_2FA_TTL_MS) {
        clearPending();
        return needForm('两步验证已超时，请重新输入账号密码');
    }
    const passcode = String(form[SLOT_PASSCODE] ?? '').trim();
    if (!passcode) return needPasscode('验证码不能为空');
    try {
        const token = await loginTwoFactor(pending.baseUrl, pending.timezone, pending.token, passcode);
        await createClient({ baseUrl: pending.baseUrl, token, timezone: pending.timezone }).version();
        saveConfig(pending.baseUrl, pending.timezone, token, pending.form);
        clearPending();
        return { type: 'success' };
    } catch (error) {
        return needPasscode(messageOf(error));
    }
}

export async function login(
    inputs: Record<string, string> | null,
    options?: { intent?: string },
): Promise<LoginResult> {
    const form = inputs ?? {};
    const intent = options?.intent ?? 'submit';
    if (intent === 'restart') {
        clearPending();
        return needForm('');
    }
    // 第二步表单只有验证码字段；凭字段名区分，避免把验证码当密码再登录一次
    if (Object.prototype.hasOwnProperty.call(form, SLOT_PASSCODE)) {
        return submitPasscode(form);
    }
    return submitCredentials(form);
}

/**
 * Token 过期（默认 30 天）时用保存的账号密码自动续登。
 *
 * 成功返回 true；没有保存密码、启用了两步验证或登录失败都返回 false，
 * 由上层按鉴权失败提示用户重新登录。
 */
export async function tryRelogin(): Promise<boolean> {
    const baseUrl = credential(SLOT_BASE_URL);
    const loginName = credential(SLOT_LOGIN);
    const password = credential(SLOT_PASSWORD);
    if (!baseUrl || !loginName || !password) return false;
    try {
        const result = await loginWithPassword(
            baseUrl,
            credential(SLOT_TIMEZONE) || DEFAULT_TIMEZONE,
            loginName,
            password,
        );
        if (result.need2FA) return false;
        ctx.credentials.put(SLOT_TOKEN, result.token);
        return true;
    } catch {
        return false;
    }
}

export function logout(): void {
    ctx.credentials.clear();
    clearPending();
    resetState();
}
