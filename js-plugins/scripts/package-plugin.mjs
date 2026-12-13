// 把一个插件目录打成 .jsplugin（ZIP），manifest.json 放在包根目录。
//
// 宿主 JsPluginLoader 只把根目录下结尾为 .js 的文件注册为 ES 模块，
// 所以 esbuild 必须 --bundle 成单个 main.js：包内没有 node_modules，
// 运行时只解析包内相对路径。
//
// 用法：node scripts/package-plugin.mjs mihealth

import { readFileSync, writeFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32 } from 'node:zlib';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pluginDir = process.argv[2];

if (!pluginDir) {
    console.error('用法：node scripts/package-plugin.mjs <插件目录名>');
    process.exit(1);
}

const srcDir = join(root, pluginDir);
if (!existsSync(join(srcDir, 'manifest.json'))) {
    console.error(`缺少 ${join(srcDir, 'manifest.json')}，先跑 npm run build 生成产物`);
    process.exit(1);
}

/** 随包保留的网页资源扩展名：与宿主 `is_packaged_entry`（Rust/Kotlin）逐条对齐 */
const WEB_ASSET_EXTENSIONS = new Set([
    'html', 'htm', 'css', 'js', 'mjs', 'svg', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'woff',
    'woff2', 'json',
]);

/** 网页资源总大小上限：超限由宿主按请求读包，首次加载会明显变慢 */
const WEB_BUNDLE_LIMIT = 1.5 * 1024 * 1024;

function extensionOf(name) {
    const index = name.lastIndexOf('.');
    return index >= 0 ? name.slice(index + 1).toLowerCase() : '';
}

/**
 * 是否属于插件包内容。
 *
 * 宿主只认三类：manifest.json、包根的 .js（QuickJS 模块图）、
 * surface/ 下的皮肤脚本与样式、web/ 下的网页静态资源。
 * 与宿主的 `is_packaged_entry` 保持一致，避免「打进去了但宿主不认」。
 */
function isPackagedEntry(rel) {
    if (rel === 'manifest.json') return true;
    if (rel.startsWith('web/')) return WEB_ASSET_EXTENSIONS.has(extensionOf(rel));
    if (rel.startsWith('surface/')) {
        const extension = extensionOf(rel);
        return extension === 'js' || extension === 'css';
    }
    return rel.endsWith('.js');
}

/** 递归收集需要打进包的文件：manifest.json、所有 .js、surface 皮肤与 web/ 网页资源 */
function collect(dir, base = dir, out = []) {
    for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        const rel = relative(base, full).replaceAll('\\', '/');
        if (statSync(full).isDirectory()) {
            // 源码目录与调试目录不进包：web-src/ 是网页源码，产物在 web/
            if (
                rel === 'src' ||
                rel === 'types' ||
                rel === 'node_modules' ||
                rel === '_debug' ||
                rel === 'web-src'
            ) continue;
            collect(full, base, out);
        } else if (isPackagedEntry(rel)) {
            const data = readFileSync(full);
            // 与宿主一致：单个皮肤文件不超过 256 KiB
            if (rel.startsWith('surface/') && data.length > 256 * 1024) {
                console.error(`皮肤文件超过 256 KiB：${rel}`);
                process.exit(1);
            }
            out.push({ name: rel, data });
        }
    }
    return out;
}

/** 校验 manifest 声明的 skin 资源都在包内（缺失时宿主也会拒载） */
function assertSkin(entries) {
    const manifestEntry = entries.find((item) => item.name === 'manifest.json');
    if (!manifestEntry) return;
    let manifest;
    try {
        manifest = JSON.parse(manifestEntry.data.toString('utf8'));
    } catch (error) {
        console.error(`manifest.json 不是合法 JSON：${error.message}`);
        process.exit(1);
    }
    const skin = manifest?.surface?.skin;
    if (!skin) return;
    const declared = [skin.script, skin.style].filter((value) => typeof value === 'string' && value.trim());
    if (declared.length === 0) {
        console.error('surface.skin 至少需要 script 或 style 之一');
        process.exit(1);
    }
    const names = new Set(entries.map((item) => item.name));
    for (const path of declared) {
        if (!path.startsWith('surface/')) {
            console.error(`皮肤资源必须位于 surface/ 下：${path}`);
            process.exit(1);
        }
        if (!names.has(path)) {
            console.error(`manifest 声明的皮肤资源不在包内：${path}`);
            process.exit(1);
        }
    }
}

/**
 * 校验网页入口与体积：
 * 宿主靠「包内有没有 web/index.html」判断该插件是否有网页形态，
 * 所以只要打了 web/ 资源就必须带入口文件。
 */
function assertWebBundle(entries) {
    const webEntries = entries.filter((item) => item.name.startsWith('web/'));
    if (webEntries.length === 0) return;
    if (!webEntries.some((item) => item.name === 'web/index.html')) {
        console.error('web/ 缺少 index.html：宿主无法识别网页入口');
        process.exit(1);
    }
    const total = webEntries.reduce((sum, item) => sum + item.data.length, 0);
    if (total > WEB_BUNDLE_LIMIT) {
        console.error(`web/ 总大小 ${(total / 1024 / 1024).toFixed(2)} MB 超过 1.5 MB 上限`);
        process.exit(1);
    }
}

// ---- 最小 ZIP 写入器（store 模式，不压缩） ----
// 不引第三方依赖：包的体积由脚本决定，用 deflate 也省不了多少，
// 但少一个 npm 包就少一处供应链风险。

function dosTime(d) {
    const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
    const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
    return { time, date };
}

function buildZip(entries) {
    const now = dosTime(new Date());
    const locals = [];
    const centrals = [];
    let offset = 0;

    for (const e of entries) {
        const nameBuf = Buffer.from(e.name, 'utf8');
        const crc = crc32(e.data) >>> 0;

        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);        // version needed
        local.writeUInt16LE(0x0800, 6);    // UTF-8 文件名
        local.writeUInt16LE(0, 8);         // store
        local.writeUInt16LE(now.time, 10);
        local.writeUInt16LE(now.date, 12);
        local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(e.data.length, 18);
        local.writeUInt32LE(e.data.length, 22);
        local.writeUInt16LE(nameBuf.length, 26);
        local.writeUInt16LE(0, 28);
        locals.push(local, nameBuf, e.data);

        const central = Buffer.alloc(46);
        central.writeUInt32LE(0x02014b50, 0);
        central.writeUInt16LE(20, 4);
        central.writeUInt16LE(20, 6);
        central.writeUInt16LE(0x0800, 8);
        central.writeUInt16LE(0, 10);
        central.writeUInt16LE(now.time, 12);
        central.writeUInt16LE(now.date, 14);
        central.writeUInt32LE(crc, 16);
        central.writeUInt32LE(e.data.length, 20);
        central.writeUInt32LE(e.data.length, 24);
        central.writeUInt16LE(nameBuf.length, 28);
        central.writeUInt32LE(offset, 42);
        centrals.push(central, nameBuf);

        offset += local.length + nameBuf.length + e.data.length;
    }

    const centralBuf = Buffer.concat(centrals);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(entries.length, 8);
    end.writeUInt16LE(entries.length, 10);
    end.writeUInt32LE(centralBuf.length, 12);
    end.writeUInt32LE(offset, 16);

    return Buffer.concat([...locals, centralBuf, end]);
}

const entries = collect(srcDir);
assertSkin(entries);
assertWebBundle(entries);
const manifest = JSON.parse(readFileSync(join(srcDir, 'manifest.json'), 'utf8'));
const outPath = join(root, `${manifest.id}.jsplugin`);

writeFileSync(outPath, buildZip(entries));
console.log(`已生成 ${outPath}`);
console.log(`  文件：${entries.map((e) => e.name).join(', ')}`);
const webEntries = entries.filter((item) => item.name.startsWith('web/'));
if (webEntries.length > 0) {
    const total = webEntries.reduce((sum, item) => sum + item.data.length, 0);
    console.log(`  网页资源：${webEntries.length} 个文件，合计 ${(total / 1024).toFixed(1)} KB`);
}
