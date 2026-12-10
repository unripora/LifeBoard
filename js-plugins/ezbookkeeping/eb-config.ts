/**
 * ezBookkeeping 连接配置：凭据槽位定义与读取。
 *
 * 登录向导（`eb-login.ts`）写这些槽位，采集/同步（`main.ts`）读它们；
 * 单独成文件是为了让两边都不依赖对方，避免循环引用。
 */

import type { EbConfig } from './eb-api.js';
import type { Defaults } from './eb-push.js';

export const SLOT_BASE_URL = 'ebBaseUrl';
export const SLOT_TOKEN = 'ebToken';
export const SLOT_LOGIN = 'ebLoginName';
export const SLOT_PASSWORD = 'ebPassword';
export const SLOT_PASSCODE = 'ebPasscode';
export const SLOT_TIMEZONE = 'ebTimezone';
export const SLOT_ACCOUNT = 'defaultAccountName';
export const SLOT_EXPENSE = 'defaultExpenseCategory';
export const SLOT_INCOME = 'defaultIncomeCategory';

export const DEFAULT_TIMEZONE = 'Asia/Shanghai';

export function credential(name: string): string {
    return (ctx.credentials.get(name) ?? '').trim();
}

export function readConfig(): EbConfig {
    return {
        baseUrl: credential(SLOT_BASE_URL),
        token: credential(SLOT_TOKEN),
        timezone: credential(SLOT_TIMEZONE) || DEFAULT_TIMEZONE,
    };
}

export function readDefaults(): Defaults {
    return {
        account: credential(SLOT_ACCOUNT),
        expenseCategory: credential(SLOT_EXPENSE),
        incomeCategory: credential(SLOT_INCOME),
    };
}

export function isConfigured(): boolean {
    const cfg = readConfig();
    return cfg.baseUrl.length > 0 && cfg.token.length > 0;
}

export function messageOf(error: unknown): string {
    if (error && typeof error === 'object' && 'message' in error) {
        return String((error as { message: unknown }).message);
    }
    return String(error);
}
