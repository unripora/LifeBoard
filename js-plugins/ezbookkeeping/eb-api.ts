/**
 * ezBookkeeping 的 HTTP 客户端。
 *
 * 只做三件事：拼鉴权头、解 `{success, result}` 信封、把错误收敛成可读文案。
 * 业务语义（映射、去重、顺延）在 `eb-sync.ts`。
 *
 * ## 数值字段一律传字符串
 *
 * 服务端模型里 `id` / `amount` 都标了 `json:",string"`，传数字会被拒；
 * 这里统一 `String(...)` 转一次，避免每个调用点各写一遍。
 */

import { accountCategoryOf, type AccountCategoryId } from './account-category.js';

/** 交易类型：2 收入 / 3 支出 / 4 转账 */
export type EbTransactionType = 2 | 3 | 4;
/** 分类类型：1 收入 / 2 支出 / 3 转账 */
export type EbCategoryType = 1 | 2 | 3;

export interface EbConfig {
    baseUrl: string;
    token: string;
    timezone: string;
}

export interface EbAccount {
    id: string;
    name: string;
    /** 目标端隐藏账户：仍参与名称匹配，但编辑时只展示、不可选 */
    hidden: boolean;
}

export interface EbCategory {
    id: string;
    name: string;
    type: number;
    children: EbCategory[];
}

export interface EbTransactionBody {
    type: EbTransactionType;
    categoryId?: string;
    /** Unix 秒 */
    time: number;
    /** 分钟，-720 ~ 840 */
    utcOffset: number;
    sourceAccountId: string;
    /** 分；服务端是 int64，必须传数字而不是字符串 */
    sourceAmount: number;
    destinationAccountId?: string;
    /** 分；仅转账 */
    destinationAmount?: number;
    comment: string;
}

/** 修改已存在交易：在新增 body 上补 `id`。 */
export interface EbTransactionModifyBody extends EbTransactionBody {
    id: string;
}

export interface EbTransactionItem {
    id: string;
    /** 毫秒 */
    time: number;
    comment: string;
}

/** 新建账户时的可选覆盖；缺省按名称猜类型、币种人民币 */
export interface CreateAccountOptions {
    category?: AccountCategoryId;
    currency?: string;
}

export interface EbClient {
    version(): Promise<string>;
    accounts(): Promise<EbAccount[]>;
    /** 新建资产账户（单账户）；类型/币种可由账户镜像提供 */
    createAccount(name: string, options?: CreateAccountOptions): Promise<string>;
    categories(): Promise<EbCategory[]>;
    createCategory(type: EbCategoryType, name: string, parentId: string): Promise<string>;
    addTransaction(body: EbTransactionBody): Promise<string>;
    /** 修改已存在交易；分类必须是二级，币种不可改。 */
    modifyTransaction(body: EbTransactionModifyBody): Promise<void>;
    recentTransactions(page: number, count: number): Promise<{ items: EbTransactionItem[]; hasMore: boolean }>;
}

/** 登录结果：拿到 token，或需要继续两步验证 */
export interface EbLoginResult {
    token: string;
    need2FA: boolean;
}

/** 鉴权失败（Token 无效 / 未开启 API 功能） */
export class EbAuthError extends Error {}

function messageOf(error: unknown): string {
    if (error && typeof error === 'object' && 'message' in error) {
        return String((error as { message: unknown }).message);
    }
    return String(error);
}

/** 解信封；`success !== true` 一律当失败，不返回半截数据 */
function unwrap(json: unknown): unknown {
    const envelope = json as
        | { success?: boolean; result?: unknown; errorMessage?: string; errorCode?: string }
        | null;
    if (!envelope || envelope.success !== true) {
        throw new Error(envelope?.errorMessage || envelope?.errorCode || 'ezBookkeeping 返回异常');
    }
    return envelope.result;
}

/**
 * 发一次请求并解信封。
 *
 * `token` 为空时不带 Authorization 头（登录接口）。
 * 这里不把 401 一律当「Token 错误」：登录失败也常以 200 + errorMessage 返回，
 * 由上层决定如何提示。
 */
async function requestJson(
    baseUrl: string,
    timezone: string,
    token: string,
    method: string,
    path: string,
    body?: unknown,
): Promise<unknown> {
    const root = baseUrl.replace(/\/+$/, '');
    const headers: Record<string, string> = { 'X-Timezone-Name': timezone };
    if (token) headers.Authorization = `Bearer ${token}`;

    let response;
    try {
        response = await ctx.http.request(
            method,
            root + path,
            body === undefined ? null : JSON.stringify(body),
            { headers, timeoutMs: 15000, contentType: 'application/json' },
        );
    } catch (error) {
        const kind = ctx.http.lastError();
        throw new Error(
            kind === 'connect' || kind === 'dns'
                ? '连接不上 ezBookkeeping（请检查地址、端口与局域网连通性）'
                : `请求 ezBookkeeping 失败：${messageOf(error)}`,
        );
    }

    if (response.status === 401 || response.status === 403) {
        throw new EbAuthError('ezBookkeeping 拒绝了访问，登录已失效，请重新登录');
    }
    if (!response.ok) {
        const bodyText = (response.body ?? '').substring(0, 120);
        throw new Error(`ezBookkeeping 返回 HTTP ${response.status}${bodyText ? `：${bodyText}` : ''}`);
    }

    let json = response.json;
    if (json === null) {
        try {
            json = JSON.parse(response.body);
        } catch {
            throw new Error('ezBookkeeping 响应不是有效 JSON');
        }
    }
    return unwrap(json);
}

/** 账号密码登录（`POST /api/authorize.json`）；返回 need2FA 时用 {@link loginTwoFactor} 继续 */
export async function loginWithPassword(
    baseUrl: string,
    timezone: string,
    loginName: string,
    password: string,
): Promise<EbLoginResult> {
    const result = (await requestJson(baseUrl, timezone, '', 'POST', '/api/authorize.json', {
        loginName,
        password,
    })) as { token?: string; need2FA?: boolean } | null;
    const token = String(result?.token ?? '');
    if (!token) throw new Error('登录响应缺少 token');
    return { token, need2FA: result?.need2FA === true };
}

/** 两步验证（`POST /api/2fa/authorize.json`），用登录返回的临时 token 换正式 token */
export async function loginTwoFactor(
    baseUrl: string,
    timezone: string,
    pendingToken: string,
    passcode: string,
): Promise<string> {
    const result = (await requestJson(baseUrl, timezone, pendingToken, 'POST', '/api/2fa/authorize.json', {
        passcode,
    })) as { token?: string } | null;
    const token = String(result?.token ?? '');
    if (!token) throw new Error('两步验证响应缺少 token');
    return token;
}

interface RawAccount {
    id?: string;
    name?: string;
    hidden?: boolean;
    subAccounts?: RawAccount[];
}

interface RawCategory {
    id?: string;
    name?: string;
    type?: number;
    parentId?: string;
    subCategories?: RawCategory[];
}

function toCategory(raw: RawCategory): EbCategory {
    return {
        id: String(raw.id ?? ''),
        name: (raw.name ?? '').trim(),
        type: Number(raw.type ?? 0),
        children: (raw.subCategories ?? []).map(toCategory),
    };
}

export function createClient(cfg: EbConfig): EbClient {
    function request(method: string, path: string, body?: unknown): Promise<unknown> {
        return requestJson(cfg.baseUrl, cfg.timezone, cfg.token, method, path, body);
    }

    return {
        async version(): Promise<string> {
            const result = (await request('GET', '/api/v1/systems/version.json')) as
                | { version?: string }
                | null;
            return result?.version ?? 'unknown';
        },

        async accounts(): Promise<EbAccount[]> {
            const result = (await request('GET', '/api/v1/accounts/list.json')) as RawAccount[] | null;
            const flat: EbAccount[] = [];
            const visit = (list: RawAccount[]) => {
                for (const item of list) {
                    const id = String(item.id ?? '');
                    const name = (item.name ?? '').trim();
                    // 隐藏账户也参与匹配：否则会给同名账户再建一个重复的
                    if (id && name) flat.push({ id, name, hidden: item.hidden === true });
                    if (item.subAccounts && item.subAccounts.length > 0) visit(item.subAccounts);
                }
            };
            visit(result ?? []);
            return flat;
        },

        async createAccount(name: string, options?: CreateAccountOptions): Promise<string> {
            const code = (options?.currency ?? '').trim().toUpperCase();
            const result = (await request('POST', '/api/v1/accounts/add.json', {
                name,
                // 有账户镜像时按镜像类型归类；否则按名称宽松匹配，兜底「现金」
                category: options?.category ?? accountCategoryOf(name),
                type: 1,
                icon: '1',
                iconType: 0,
                color: '1976D2',
                currency: /^[A-Z]{3}$/.test(code) ? code : 'CNY',
            })) as { id?: string } | null;
            const id = String(result?.id ?? '');
            if (!id) throw new Error(`新建账户「${name}」失败：响应缺少 id`);
            return id;
        },

        async categories(): Promise<EbCategory[]> {
            const result = (await request(
                'GET',
                '/api/v1/transaction/categories/list.json?type=0',
            )) as Record<string, RawCategory[]> | null;
            const flat: EbCategory[] = [];
            for (const key of Object.keys(result ?? {})) {
                for (const item of result?.[key] ?? []) {
                    flat.push(toCategory(item));
                }
            }
            return flat;
        },

        async createCategory(type: EbCategoryType, name: string, parentId: string): Promise<string> {
            const result = (await request('POST', '/api/v1/transaction/categories/add.json', {
                name,
                type,
                parentId: parentId || '0',
                // 图标是数值 id（≥1），不是图标名；1 是内置图标表的第一项
                icon: '1',
                iconType: 0,
                color: '1976D2',
            })) as { id?: string } | null;
            const id = String(result?.id ?? '');
            if (!id) throw new Error(`新建分类「${name}」失败：响应缺少 id`);
            return id;
        },

        async addTransaction(body: EbTransactionBody): Promise<string> {
            const result = (await request('POST', '/api/v1/transactions/add.json', body)) as
                | { id?: string }
                | null;
            return String(result?.id ?? '');
        },

        async modifyTransaction(body: EbTransactionModifyBody): Promise<void> {
            await request('POST', '/api/v1/transactions/modify.json', body);
        },

        async recentTransactions(
            page: number,
            count: number,
        ): Promise<{ items: EbTransactionItem[]; hasMore: boolean }> {
            const query =
                `/api/v1/transactions/list.json?count=${count}&page=${page}` +
                '&trim_account=true&trim_category=true&trim_tag=true';
            const result = (await request('GET', query)) as
                | { items?: Array<{ id?: string; time?: number; comment?: string }> }
                | null;
            const items = (result?.items ?? []).map((item) => ({
                id: String(item.id ?? ''),
                time: Number(item.time ?? 0),
                comment: item.comment ?? '',
            }));
            return { items, hasMore: items.length >= count };
        },
    };
}
