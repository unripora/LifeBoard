// AES-128-ECB + PKCS7，只用于短信登录时的手机号与验证码加密。
//
// ## 为什么自己实现
//
// 宿主只给了 md5 / sha1 / sha256（ctx.crypto），没有 AES。QuickJS 里也没有
// WebCrypto，所以这一段必须自己写。原 Python 工具（core/crypto.py）本来就是
// 纯标准库实现，这里按同样的算法逐行移植，S-box 打表避免启动时算 256×256。
//
// 参数来自协议实测：key = secret 的后 16 个字符（UTF-8），ECB 无 IV，
// PKCS7 补齐，结果 base64。用错模式（CBC）不会报错，只会拿到乱码 base64，
// 服务端回一句笼统的「参数错误」，排查代价很高——所以这里写死 ECB。
//
// 已用 FIPS-197 标准向量校验：key=000102…0f、明文 00112233…eeff
// → 69c4e0d86a7b0430d8cdb78070b4c55a（见 _debug/nte-smoke.mjs）。

/// <reference path="../types/index.d.ts" />

import { base64, utf8Bytes } from './util.js';

/** 标准 AES S-box */
const SBOX: number[] = [
    0x63, 0x7c, 0x77, 0x7b, 0xf2, 0x6b, 0x6f, 0xc5, 0x30, 0x01, 0x67, 0x2b, 0xfe, 0xd7, 0xab, 0x76,
    0xca, 0x82, 0xc9, 0x7d, 0xfa, 0x59, 0x47, 0xf0, 0xad, 0xd4, 0xa2, 0xaf, 0x9c, 0xa4, 0x72, 0xc0,
    0xb7, 0xfd, 0x93, 0x26, 0x36, 0x3f, 0xf7, 0xcc, 0x34, 0xa5, 0xe5, 0xf1, 0x71, 0xd8, 0x31, 0x15,
    0x04, 0xc7, 0x23, 0xc3, 0x18, 0x96, 0x05, 0x9a, 0x07, 0x12, 0x80, 0xe2, 0xeb, 0x27, 0xb2, 0x75,
    0x09, 0x83, 0x2c, 0x1a, 0x1b, 0x6e, 0x5a, 0xa0, 0x52, 0x3b, 0xd6, 0xb3, 0x29, 0xe3, 0x2f, 0x84,
    0x53, 0xd1, 0x00, 0xed, 0x20, 0xfc, 0xb1, 0x5b, 0x6a, 0xcb, 0xbe, 0x39, 0x4a, 0x4c, 0x58, 0xcf,
    0xd0, 0xef, 0xaa, 0xfb, 0x43, 0x4d, 0x33, 0x85, 0x45, 0xf9, 0x02, 0x7f, 0x50, 0x3c, 0x9f, 0xa8,
    0x51, 0xa3, 0x40, 0x8f, 0x92, 0x9d, 0x38, 0xf5, 0xbc, 0xb6, 0xda, 0x21, 0x10, 0xff, 0xf3, 0xd2,
    0xcd, 0x0c, 0x13, 0xec, 0x5f, 0x97, 0x44, 0x17, 0xc4, 0xa7, 0x7e, 0x3d, 0x64, 0x5d, 0x19, 0x73,
    0x60, 0x81, 0x4f, 0xdc, 0x22, 0x2a, 0x90, 0x88, 0x46, 0xee, 0xb8, 0x14, 0xde, 0x5e, 0x0b, 0xdb,
    0xe0, 0x32, 0x3a, 0x0a, 0x49, 0x06, 0x24, 0x5c, 0xc2, 0xd3, 0xac, 0x62, 0x91, 0x95, 0xe4, 0x79,
    0xe7, 0xc8, 0x37, 0x6d, 0x8d, 0xd5, 0x4e, 0xa9, 0x6c, 0x56, 0xf4, 0xea, 0x65, 0x7a, 0xae, 0x08,
    0xba, 0x78, 0x25, 0x2e, 0x1c, 0xa6, 0xb4, 0xc6, 0xe8, 0xdd, 0x74, 0x1f, 0x4b, 0xbd, 0x8b, 0x8a,
    0x70, 0x3e, 0xb5, 0x66, 0x48, 0x03, 0xf6, 0x0e, 0x61, 0x35, 0x57, 0xb9, 0x86, 0xc1, 0x1d, 0x9e,
    0xe1, 0xf8, 0x98, 0x11, 0x69, 0xd9, 0x8e, 0x94, 0x9b, 0x1e, 0x87, 0xe9, 0xce, 0x55, 0x28, 0xdf,
    0x8c, 0xa1, 0x89, 0x0d, 0xbf, 0xe6, 0x42, 0x68, 0x41, 0x99, 0x2d, 0x0f, 0xb0, 0x54, 0xbb, 0x16,
];

/** GF(2^8) 乘法，模 x^8+x^4+x^3+x+1（0x11b） */
function gfMul(a: number, b: number): number {
    let p = 0;
    let x = a & 0xff;
    let y = b;
    for (let i = 0; i < 8; i++) {
        if (y & 1) p ^= x;
        const hi = x & 0x80;
        x = (x << 1) & 0xff;
        if (hi) x ^= 0x1b;
        y >>= 1;
    }
    return p & 0xff;
}

/** 11 组轮密钥，每组 16 字节 */
function expandKey(key: number[]): number[][] {
    const words: number[][] = [];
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
    const roundKeys: number[][] = [];
    for (let r = 0; r < 11; r++) {
        const rk: number[] = [];
        for (let w = 0; w < 4; w++) {
            const word = words[r * 4 + w];
            rk.push(word[0], word[1], word[2], word[3]);
        }
        roundKeys.push(rk);
    }
    return roundKeys;
}

/** 加密一个 16 字节块。状态按列优先：s[col*4 + row] */
function encryptBlock(block: number[], roundKeys: number[][]): number[] {
    let s = block.slice();
    const rk0 = roundKeys[0];
    for (let i = 0; i < 16; i++) s[i] ^= rk0[i];

    for (let rnd = 1; rnd <= 10; rnd++) {
        // SubBytes
        for (let i = 0; i < 16; i++) s[i] = SBOX[s[i]];
        // ShiftRows：第 r 行循环左移 r 位
        const t: number[] = new Array(16);
        for (let c = 0; c < 4; c++) {
            for (let r = 0; r < 4; r++) {
                t[c * 4 + r] = s[((c + r) % 4) * 4 + r];
            }
        }
        s = t;
        // MixColumns（最后一轮不做）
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
        // AddRoundKey
        const rk = roundKeys[rnd];
        for (let i = 0; i < 16; i++) s[i] ^= rk[i];
    }
    return s;
}

/**
 * 用原始 16 字节密钥加密单个分组（不做补齐）。仅供 _debug 校验向量使用。
 */
export function encryptBlockRaw(key: number[], block: number[]): number[] {
    return encryptBlock(block, expandKey(key));
}

/**
 * AES-128-ECB + PKCS7 → Base64。
 *
 * @param text 明文（手机号 / 验证码，都是 ASCII）
 * @param secret 协议密钥；只取后 16 个字符作为 key，与原实现一致
 */
export function aesEcbBase64(text: string, secret: string): string {
    const keyStr = secret.slice(-16);
    const key = utf8Bytes(keyStr);
    if (key.length !== 16) {
        throw new Error('AES key 长度异常：secret 不足 16 字节');
    }
    const data = utf8Bytes(text);
    const pad = 16 - (data.length % 16);
    for (let i = 0; i < pad; i++) data.push(pad);

    const roundKeys = expandKey(key);
    const out: number[] = [];
    for (let off = 0; off < data.length; off += 16) {
        const block = encryptBlock(data.slice(off, off + 16), roundKeys);
        for (let i = 0; i < 16; i++) out.push(block[i]);
    }
    return base64(out);
}
