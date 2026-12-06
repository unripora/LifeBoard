// 异环 JS 插件 —— 与协议无关的通用工具
//
// 这里只放「QuickJS 没有、但处处要用」的东西：UTF-8 编码、摘要、日期、
// 手机号打码。协议常量与请求全部在 api.ts，AES 在 aes.ts。
//
// 注意：本文件不含任何 Node / 浏览器全局对象。QuickJS 里没有 TextEncoder、
// Buffer、atob，所以编码一律走 ctx.codec，字节用 number[]。

/// <reference path="../types/index.d.ts" />

/** 手写 UTF-8 编码：ctx.crypto.* 只收字节，QuickJS 又没有 TextEncoder */
export function utf8Bytes(str: string): number[] {
    const out: number[] = [];
    for (let i = 0; i < str.length; i++) {
        let code = str.charCodeAt(i);
        if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
            const low = str.charCodeAt(i + 1);
            if (low >= 0xdc00 && low <= 0xdfff) {
                code = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00);
                i++;
            }
        }
        if (code < 0x80) {
            out.push(code);
        } else if (code < 0x800) {
            out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
        } else if (code < 0x10000) {
            out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
        } else {
            out.push(
                0xf0 | (code >> 18),
                0x80 | ((code >> 12) & 0x3f),
                0x80 | ((code >> 6) & 0x3f),
                0x80 | (code & 0x3f),
            );
        }
    }
    return out;
}

/**
 * MD5 十六进制小写。
 *
 * 统一转小写是必须的：协议里的 `sign` / `ds` 都是小写十六进制，
 * 而不同宿主实现给的大小写并不一致（假宿主就返回大写）。这里收口一次，
 * 避免「本地能过、真机签名错」。
 */
export function md5Hex(str: string): string {
    return ctx.crypto.md5Hex(utf8Bytes(str)).toLowerCase();
}

/** 字节 → 标准 Base64 */
export function base64(bytes: number[]): string {
    return ctx.codec.base64Encode(bytes);
}

/** 手机号打码：138****8000。日志与界面都只出现这个形态 */
export function maskPhone(phone: string): string {
    const digits = String(phone || '').replace(/\D/g, '');
    if (digits.length < 7) return digits ? digits.slice(0, 3) + '****' : '';
    return digits.slice(0, 3) + '****' + digits.slice(-4);
}

/** 本地时区的 YYYY-MM-DD；宿主按日聚合也用这个口径 */
export function todayString(): string {
    const d = new Date();
    const m = d.getMonth() + 1;
    const day = d.getDate();
    return d.getFullYear() + '-' + (m < 10 ? '0' + m : '' + m) + '-' + (day < 10 ? '0' + day : '' + day);
}

/** 毫秒时间戳 → HH:mm（本地时区） */
export function clockOf(ms: number): string {
    if (!ms) return '';
    const d = new Date(ms);
    const h = d.getHours();
    const min = d.getMinutes();
    return (h < 10 ? '0' + h : '' + h) + ':' + (min < 10 ? '0' + min : '' + min);
}

/** 安全取数：字符串里是纯数字也认，其它一律给默认值 */
export function num(value: unknown, fallback = 0): number {
    if (typeof value === 'number' && isFinite(value)) return value;
    if (typeof value === 'string' && value.trim() !== '') {
        const n = Number(value);
        if (isFinite(n)) return n;
    }
    return fallback;
}

/**
 * 安全取字符串。
 *
 * **数字必须转成字符串**，不能丢。这一点踩过坑：用户中心返回的 `uid`、
 * 角色列表里的 `roleId`/`gameId`/`serverId` 在 JSON 里都是数字字面量，
 * 早先这里只认 `typeof === 'string'`，于是这些 ID 全变成空串——
 * token 有值所以登录报了成功，uid 却是空，宿主 `loadCreds` 判不出登录态，
 * 界面表现为「登录完立刻变未登录」。原版 Python 用 `str(x)`，对数字是有效的。
 *
 * 布尔/对象/数组仍然不认：那些位置本就不该是字符串，硬转只会掩盖协议问题。
 */
export function str(value: unknown): string {
    if (typeof value === 'string') return value;
    if (typeof value === 'number' && isFinite(value)) return String(value);
    return '';
}
