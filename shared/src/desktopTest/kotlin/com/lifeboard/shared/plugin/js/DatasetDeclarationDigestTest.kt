package com.lifeboard.shared.plugin.js

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals

/**
 * 声明摘要的稳定性：语义字段变才变，配额字段变不变。
 *
 * Rust 侧必须复刻同一拼接顺序，否则同一份授权在两端判定不一致。
 */
class DatasetDeclarationDigestTest {

    private fun declaration(
        key: String = "bills",
        schema: Int = 1,
        displayName: String? = "账单流水",
        maxRecords: Int? = 100,
        maxRecordBytes: Int? = 256,
    ) = JsDatasetDeclaration(
        key = key,
        schema = schema,
        displayName = displayName,
        retentionDays = 30,
        maxRecords = maxRecords,
        maxRecordBytes = maxRecordBytes,
    )

    @Test
    fun 相同声明得到相同摘要() {
        assertEquals(
            DatasetDeclarationDigest.of("p", declaration()),
            DatasetDeclarationDigest.of("p", declaration()),
        )
    }

    @Test
    fun key_schema_展示名变化会改变摘要() {
        val base = DatasetDeclarationDigest.of("p", declaration())
        assertNotEquals(base, DatasetDeclarationDigest.of("p", declaration(key = "other")))
        assertNotEquals(base, DatasetDeclarationDigest.of("p", declaration(schema = 2)))
        assertNotEquals(base, DatasetDeclarationDigest.of("p", declaration(displayName = "新名字")))
    }

    @Test
    fun 配额变化不改变摘要() {
        val base = DatasetDeclarationDigest.of("p", declaration())
        assertEquals(base, DatasetDeclarationDigest.of("p", declaration(maxRecords = 999)))
        assertEquals(base, DatasetDeclarationDigest.of("p", declaration(maxRecordBytes = 1024)))
    }

    @Test
    fun 不同_provider_的相同声明摘要不同() {
        assertNotEquals(
            DatasetDeclarationDigest.of("p1", declaration()),
            DatasetDeclarationDigest.of("p2", declaration()),
        )
    }
}
