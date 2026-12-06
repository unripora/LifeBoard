// 以 nte/manifest.json 为唯一真相，生成「同代码、不同账号」的变体清单。
//
// 为什么需要这个脚本：
// 宿主一个插件 id 只有一套凭据槽、一套指标命名空间（`PluginMetric` 只有
// metricKey + value，没有账号维度；未声明的 metricKey 会被 rejected）。
// 所以多账号最稳的做法是「一个账号一个插件 id」，代码完全共用，
// 只有 manifest 里的 id / name / description 不同。
//
// 但两份清单会漂移：改了版本号只改一份，装的时候才发现在覆盖确认里对不上，
// 或者 A 已经 0.1.6、B 还停在 0.1.5。所以 B 的清单**不手写**，每次构建前
// 从模板重新生成，只保留三处差异。

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const templatePath = join(root, 'nte', 'manifest.json');
const variantsPath = join(root, 'nte', 'variants.json');

if (!existsSync(templatePath)) {
    console.error('缺少 nte/manifest.json');
    process.exit(1);
}
if (!existsSync(variantsPath)) {
    console.error('缺少 nte/variants.json');
    process.exit(1);
}

const template = JSON.parse(readFileSync(templatePath, 'utf8'));
const variants = JSON.parse(readFileSync(variantsPath, 'utf8'));

if (!Array.isArray(variants) || variants.length === 0) {
    console.error('nte/variants.json 应为非空数组');
    process.exit(1);
}

const seen = new Set([template.id]);

for (const v of variants) {
    if (!v || typeof v.id !== 'string' || !v.id.trim()) {
        console.error('变体缺少 id：' + JSON.stringify(v));
        process.exit(1);
    }
    // 宿主只禁冒号（它是插件 key 的分隔符），其余不校验；但 id 重复会让两个包
    // 互相覆盖，这里必须自己挡住。
    if (v.id.includes(':')) {
        console.error(`变体 id 不能含 ':'：${v.id}`);
        process.exit(1);
    }
    if (seen.has(v.id)) {
        console.error(`插件 id 重复：${v.id}`);
        process.exit(1);
    }
    seen.add(v.id);

    const dir = v.dir || ('nte-' + v.id.split('.').pop());
    // 键序沿用模板：id/name/version/versionCode 仍在最前面，人工核对方便
    const manifest = {
        ...template,
        id: v.id,
        name: v.name || (template.name + ' ' + v.id.split('.').pop().toUpperCase()),
        description: (template.description || '') + (v.note ? ' · ' + v.note : ''),
    };

    const outDir = join(root, dir);
    mkdirSync(outDir, { recursive: true });
    const outPath = join(outDir, 'manifest.json');
    writeFileSync(outPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    console.log(`${dir}/manifest.json  ← id=${manifest.id}, versionCode=${manifest.versionCode}`);
}

console.log('变体清单已与模板同步（版本号、指标、凭据槽、域名白名单均跟随模板）');
