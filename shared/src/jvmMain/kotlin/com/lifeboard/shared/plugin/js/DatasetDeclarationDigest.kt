package com.lifeboard.shared.plugin.js

import java.security.MessageDigest

/**
 * provider 数据集声明的摘要，用于绑定读取授权。
 *
 * ## 只摘要语义字段
 *
 * 参与摘要的是 `provider id + key + schema + displayName`。
 * `retentionDays` / `maxRecords` / `maxRecordBytes` 属于存储配额，
 * 调整它们不该让用户重新授权——否则一次限额微调就会把已授权插件全部打断。
 *
 * ## 为什么必须带 provider id
 *
 * 同一个 key/schema 可能被多个插件声明。不带 provider id 时，
 * 两条不同插件的相同声明会得到同一摘要，授权校验就失去了区分能力。
 *
 * Rust 侧（M3）必须用完全相同的拼接顺序与分隔符，否则同一份授权在两端判定不一致。
 */
object DatasetDeclarationDigest {

    fun of(providerPluginId: String, declaration: JsDatasetDeclaration): String {
        val canonical = buildString {
            append(providerPluginId).append('\n')
            append(declaration.key).append('\n')
            append(declaration.schema).append('\n')
            append(declaration.displayName.orEmpty())
        }
        return sha256Hex(canonical)
    }

    private fun sha256Hex(text: String): String {
        val bytes = MessageDigest.getInstance("SHA-256")
            .digest(text.toByteArray(Charsets.UTF_8))
        return bytes.joinToString("") { b -> "%02x".format(b.toInt() and 0xFF) }
    }
}
