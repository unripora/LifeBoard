// 小米健康 JS 插件 —— 小米加密协议
//
// 这一层的职责边界：
// - client.ts 管 cookie 存储与请求发出（宿主 ctx.http 只是运输层）
// - 本文件不管业务语义，只负责「把参数按小米要求签名后发出去」

/// <reference path="../types/index.d.ts" />

import {
    absoluteUrl,
    asNumber,
    b64decode,
    b64encode,
    formEncode,
    md5Hex,
    randomBytes,
    rc4,
    sha1Base64,
    sha256BytesBase64,
    utf8Bytes,
} from './util.js';

export const ACCOUNT = 'https://account.xiaomi.com';
export const IDENTITY = 'https://account.xiaomi.com/identity';
export const SID = 'miothealth';
export const SDK_VERSION = 'accountsdk-18.8.15';

/**
 * passport（登录）请求的 UA。
 *
 * 参考实现 external/mihealth-api/login.py 的 AGENT 就是这一串，登录全程都用它；
 * 不设置时宿主不会补 UA，passport 看到的客户端指纹与「官方 App」不符，
 * 会提高风控分（表现为 70016，极端时是 350008）。
 */
export const PASSPORT_UA = 'XiaomiHealthApi-ABCDE APP/com.xiaomi.mihome APPV/10.5.201';

const JSON_PREFIX = '&&&START&&&';

/** 签名参数表。值允许 null / undefined，签名的第一步会把它们剔掉。 */
export type SignParams = Record<string, string | number | null | undefined>;

export interface SignedQuery {
    /** 可直接拼到 URL 后面、形如 `a=..&signature=..&_nonce=..` 的 query 串 */
    query: string;
    /** 本次使用的 nonce，解密响应时要用同一个 */
    nonce: string;
}

// ---------- Cookie ----------
//
// cookie 由 client.ts 自己管理（见其中的 jar），不经宿主 CookieJar。
// 早期手写版本确实因为 OkHttp 在自动重定向时剔除 Cookie 头而丢过会话，
// 但根因是「让宿主替我们跟跳转」。现在跳转也由插件自己逐跳发起，
// 每一跳的 Set-Cookie 当场收下、下一跳按域重新拼，不再有这个缺口。

// ---------- 小米签名 ----------
//
// 全流程最容易写错的地方，逐条对齐 Kotlin 实现：
//   1. rc4_hash__ 自身也要被 RC4 加密（它是在加密循环之前插入明文表的）
//   2. signature 与 _nonce 是明文追加，不参与 RC4
//   3. 排序集合是 params ∪ {rc4_hash__}，按 key 升序
//   4. RC4 必须 drop 1024，且同一状态对象连续加密

export function nonce(): string {
    // 8 随机字节 + int32BE(分钟级时间戳)，共 12 字节
    const bytes = randomBytes(8);
    const minutes = Math.floor(Date.now() / 60000);
    bytes.push((minutes >>> 24) & 0xff);
    bytes.push((minutes >>> 16) & 0xff);
    bytes.push((minutes >>> 8) & 0xff);
    bytes.push(minutes & 0xff);
    return b64encode(bytes);
}

export function sessionKey(ssecurity: string, nonceValue: string): string {
    const a = b64decode(ssecurity);
    const b = b64decode(nonceValue);
    return sha256BytesBase64(a.concat(b));
}

/** 取纯 path，去掉 scheme/host/query */
function pathOf(url: string): string {
    if (url.indexOf('://') >= 0) {
        const afterScheme = url.slice(url.indexOf('://') + 3);
        const slash = afterScheme.indexOf('/');
        const pathAndQuery = slash < 0 ? '/' : afterScheme.slice(slash);
        return pathAndQuery.split('?')[0];
    }
    return url.split('?')[0];
}

/**
 * 对参数签名。
 *
 * @returns 形如 `a=..&b=..&signature=..&_nonce=..` 的 query 串（已是可拼接形态）
 */
export function signQuery(
    method: string,
    url: string,
    params: SignParams,
    ssecurity: string,
): SignedQuery {
    const p = pathOf(url);
    const upper = method.toUpperCase();
    // nonce 必须只生成一次：sessionKey 用它算，_nonce 要把它作为明文原样带上。
    // 生成两次会导致服务端算出的 key 和我们对不上，表现为解密出乱码
    const nonceValue = nonce();
    const skey = sessionKey(ssecurity, nonceValue);

    // 步骤 A：明文表（value 非空白的项）
    const plain: Record<string, string> = {};
    Object.keys(params).forEach((k) => {
        const v = params[k];
        if (v == null) return;
        const s = String(v);
        if (s.trim() === '') return;
        plain[k] = s;
    });

    const sortedKeys = Object.keys(plain).sort();

    // rc4_hash__ = b64(SHA1(method & path & k=v & ... & skey))
    const hashSource =
        upper +
        '&' +
        p +
        '&' +
        sortedKeys.map((k) => k + '=' + plain[k]).join('&') +
        '&' +
        skey;
    const rc4Hash = sha1Base64(utf8Bytes(hashSource));

    // 步骤 B：rc4_hash__ 进入明文表，后续一起参与加密
    plain['rc4_hash__'] = rc4Hash;

    // 步骤 C：按 key 升序，用同一 RC4 状态连续加密
    const allKeys = Object.keys(plain).sort();
    const stream = rc4(b64decode(skey));
    const encrypted: Record<string, string> = {};
    allKeys.forEach((k) => {
        encrypted[k] = b64encode(stream(utf8Bytes(plain[k])));
    });

    // 步骤 D：signature = b64(SHA1(method & path & k=b64v & ... & skey))
    const sigSource =
        upper +
        '&' +
        p +
        '&' +
        allKeys.map((k) => k + '=' + encrypted[k]).join('&') +
        '&' +
        skey;
    const signature = sha1Base64(utf8Bytes(sigSource));

    // 步骤 E：signature 与 _nonce 明文追加
    const parts = allKeys.map((k) => encodeURIComponent(k) + '=' + encodeURIComponent(encrypted[k]));
    parts.push('signature=' + encodeURIComponent(signature));
    parts.push('_nonce=' + encodeURIComponent(nonceValue));
    return { query: parts.join('&'), nonce: nonceValue };
}

/** 解密响应体：rc4(b64dec(sessionKey), b64dec(body)) 再按 UTF-8 解码 */
export function decryptBody(ssecurity: string, nonceValue: string, bodyB64: string): string {
    const key = b64decode(sessionKey(ssecurity, nonceValue));
    const data = b64decode(bodyB64);
    const out = rc4(key)(data);
    return utf8Decode(out);
}

// ---------- UTF-8 解码 ----------

export function utf8Decode(bytes: number[]): string {
    let out = '';
    let i = 0;
    while (i < bytes.length) {
        const b0 = bytes[i++] & 0xff;
        let cp: number;
        if (b0 < 0x80) {
            cp = b0;
        } else if (b0 < 0xe0) {
            cp = ((b0 & 0x1f) << 6) | (bytes[i++] & 0x3f);
        } else if (b0 < 0xf0) {
            cp = ((b0 & 0x0f) << 12) | ((bytes[i++] & 0x3f) << 6) | (bytes[i++] & 0x3f);
        } else {
            cp =
                ((b0 & 0x07) << 18) |
                ((bytes[i++] & 0x3f) << 12) |
                ((bytes[i++] & 0x3f) << 6) |
                (bytes[i++] & 0x3f);
        }
        out += String.fromCodePoint(cp);
    }
    return out;
}

// ---------- 响应解析 ----------

/**
 * 剥掉 `&&&START&&&` 前缀后 JSON.parse。
 *
 * 响应体是外部数据结构，返回 `any` 由各调用点自行收窄：那些字段名
 * （`_sign`、`ssecurity`、`code`…）就是小米协议本身，给它硬编类型只会
 * 在服务端加字段时被迫改一遍，而容错仍然要写。
 */
export function parseMiapi(body: string): any {
    const text = String(body || '');
    const idx = text.indexOf(JSON_PREFIX);
    const clean = (idx >= 0 ? text.slice(idx + JSON_PREFIX.length) : text).trim();
    try {
        return JSON.parse(clean);
    } catch (e) {
        return null;
    }
}

export function ua(deviceId: string, userId: string | number): string {
    return (
        'MiFit/3.59.0 (Android 14; en_US) Resolution/1080x2400 Version/3.59.0 ' +
        'Stage/Production DeviceId/' + deviceId + ' UserId/' + (userId || '0')
    );
}

export function identityUa(deviceId: string, userId: string | number): string {
    return (
        'MiHome/11.3.203 (com.xiaomi.mihome; build:11.3.203; Android 9) APP/com.xiaomi.mihome ' +
        'APPV/11.3.203 DeviceId/' + deviceId + ' UserId/' + (userId || '0') +
        ' Platform/Android Region/CN L/zh_CN'
    );
}

export { absoluteUrl, asNumber, formEncode, md5Hex };
