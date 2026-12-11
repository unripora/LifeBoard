// 把 TypeScript 测试入口用 esbuild 打到临时目录再执行。
//
// 插件的业务代码是 TS，而仓库里没有测试框架（也不该为此引一个）。
// 用 esbuild 打一次单文件、`import()` 运行，既复用同一份源码，
// 又不把测试依赖带进插件包。
//
// 用法：node scripts/run-ts-test.mjs _debug/bills-sync.test.ts

import { build } from 'esbuild';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const entry = process.argv[2];
if (!entry) {
    console.error('用法：node scripts/run-ts-test.mjs <测试入口.ts>');
    process.exit(1);
}

const tempRoot = fileURLToPath(new URL('../../tmp/', import.meta.url));
mkdirSync(tempRoot, { recursive: true });
const dir = mkdtempSync(join(tempRoot, 'plugin-test-'));
const outfile = join(dir, 'test.mjs');

try {
    await build({
        entryPoints: [entry],
        bundle: true,
        format: 'esm',
        platform: 'node',
        target: 'node18',
        outfile,
        logLevel: 'warning',
    });
    await import(pathToFileURL(outfile).href);
} catch (error) {
    console.error(error);
    process.exitCode = 1;
} finally {
    rmSync(dir, { recursive: true, force: true });
}
