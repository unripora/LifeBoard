// 把插件的 `web-src/` 构建成 `web/`（原生 JS，不引 UI 框架）。
//
// 为什么需要构建而不是直接拷：
// 1. 宿主（Android/JVM 侧）会把 `web/index.html` 里的相对 css/js **内联**成自包含文档，
//    内联后 `<script type="module">` 的 import 语义会失效，所以脚本必须打成单文件；
// 2. 安装包里只能有 `web/`，`web-src/` 属于源码，不能进包；
// 3. 每次全量重建，避免源文件删除后产物里残留旧文件；
// 4. 在这里卡住体积上限，超限直接失败。
//
// 用法：node scripts/build-web.mjs linuxdo

import { readFileSync, writeFileSync, readdirSync, statSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

/** 网页资源总大小上限：与宿主内联/按请求读包的成本相关 */
const MAX_TOTAL_BYTES = 1.5 * 1024 * 1024;

/** 由 esbuild 打包的入口；其余文件按原样拷贝 */
const ENTRY = 'app.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pluginDir = process.argv[2];

if (!pluginDir) {
    console.error('用法：node scripts/build-web.mjs <插件目录名>');
    process.exit(1);
}

const srcDir = join(root, pluginDir, 'web-src');
const outDir = join(root, pluginDir, 'web');

if (!existsSync(join(srcDir, ENTRY))) {
    console.error(`缺少 ${join(srcDir, ENTRY)}：网页入口必须存在`);
    process.exit(1);
}

/** 递归收集源文件，返回相对路径（统一用 / 分隔，与包内路径一致） */
function collect(dir, base = dir, out = []) {
    for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        if (statSync(full).isDirectory()) {
            collect(full, base, out);
        } else {
            out.push(relative(base, full).replaceAll('\\', '/'));
        }
    }
    return out;
}

const files = collect(srcDir);

// 每次全量重建：源文件删除后产物里不应残留
rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

// 1. 非脚本资源原样拷贝（html/css/图片）；脚本统一由 esbuild 处理
for (const name of files) {
    if (name.endsWith('.js')) continue;
    const target = join(outDir, name);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, readFileSync(join(srcDir, name)));
}

// 2. 打成一个经典脚本：没有 import/export，内联进页面后照样能跑
await build({
    entryPoints: [join(srcDir, ENTRY)],
    outfile: join(outDir, ENTRY),
    bundle: true,
    format: 'iife',
    target: 'es2020',
    logLevel: 'warning',
});

if (!existsSync(join(outDir, 'index.html'))) {
    console.error('web-src 缺少 index.html：宿主只认 web/index.html 作为网页入口');
    process.exit(1);
}

const outputs = collect(outDir);
let total = 0;
for (const name of outputs) total += statSync(join(outDir, name)).size;
if (total > MAX_TOTAL_BYTES) {
    console.error(`web/ 总大小超过上限：${(total / 1024 / 1024).toFixed(2)} MB > 1.5 MB`);
    rmSync(outDir, { recursive: true, force: true });
    process.exit(1);
}

console.log(`已生成 ${outDir}`);
console.log(`  文件 ${outputs.length} 个（${outputs.join(', ')}），合计 ${(total / 1024).toFixed(1)} KB`);
