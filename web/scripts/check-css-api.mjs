import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * CSS API 契约校验。
 *
 * 读取 documents/CSS-API.md 中所有反引号包裹的 `lb-*` 类名，逐一确认它们仍
 * 定义在 web/src/theme/theme.css。改名或删除稳定类名会让脚本失败，
 * 从而在构建阶段拦住「悄悄破坏用户样式」的改动。
 */
const here = dirname(fileURLToPath(import.meta.url))
const docPath = resolve(here, '../../documents/CSS-API.md')
const cssPath = resolve(here, '../src/theme/theme.css')

const doc = readFileSync(docPath, 'utf8')
const css = readFileSync(cssPath, 'utf8')

const declared = new Set()
for (const match of doc.matchAll(/`(lb-[a-z0-9-]+)`/g)) {
  declared.add(match[1])
}

const defined = new Set()
for (const match of css.matchAll(/\.(lb-[a-z0-9-]+)/g)) {
  defined.add(match[1])
}

const missing = [...declared].filter((name) => !defined.has(name)).sort()
if (missing.length > 0) {
  console.error('CSS API 校验失败：以下稳定类名在 theme.css 中不存在：')
  for (const name of missing) console.error(`  - .${name}`)
  console.error('改名时请保留旧类名并更新 documents/CSS-API.md。')
  process.exit(1)
}

console.log(`CSS API 校验通过：${declared.size} 个稳定类名均存在。`)
