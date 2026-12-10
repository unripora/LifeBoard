package com.lifeboard.shared.plugin.js

import com.lifeboard.shared.repository.DatasetLimits
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

/**
 * manifest 的 `datasets` / `consumes` 解析与拒载规则。
 *
 * 与 Rust `plugins::package` 的 `parse_datasets` / `parse_consumes` 保持同一口径：
 * 非法声明必须让整包加载失败，不能静默丢弃。
 */
class JsPluginManifestDatasetsTest {

    @Test
    fun 声明为provider时解析出数据集() {
        val manifest = JsPluginManifest.parse(
            """
            {
              "id": "com.example.provider",
              "datasets": [
                {"key": "bills", "schema": 1, "displayName": "账单", "retentionDays": 30, "maxRecords": 5000, "maxRecordBytes": 8192}
              ]
            }
            """.trimIndent(),
        )
        assertNotNull(manifest)
        assertEquals(1, manifest.datasets.size)
        val dataset = manifest.datasets.single()
        assertEquals("bills", dataset.key)
        assertEquals(1, dataset.schema)
        assertEquals("账单", dataset.displayName)
        assertEquals(30, dataset.retentionDays)
        assertEquals(5000, dataset.maxRecords)
        assertEquals(8192, dataset.maxRecordBytes)
        assertTrue(manifest.consumes.isEmpty())
    }

    @Test
    fun 声明为consumer时解析出依赖() {
        val manifest = JsPluginManifest.parse(
            """{"id":"com.example.consumer","consumes":[{"provider":"com.example.provider","key":"bills","schema":1}]}""",
        )
        assertNotNull(manifest)
        assertEquals(
            JsDatasetConsumption("com.example.provider", "bills", 1),
            manifest.consumes.single(),
        )
        assertTrue(manifest.datasets.isEmpty())
    }

    @Test
    fun 未声明时两个列表都为空() {
        val manifest = JsPluginManifest.parse("""{"id":"com.example.plain"}""")
        assertNotNull(manifest)
        assertTrue(manifest.datasets.isEmpty())
        assertTrue(manifest.consumes.isEmpty())
    }

    @Test
    fun 重复的datasetKey拒载() {
        val error = parseFailure(
            """{"id":"com.example.p","datasets":[{"key":"bills","schema":1},{"key":"bills","schema":2}]}""",
        )
        assertTrue(error.contains("重复 key"), error)
    }

    @Test
    fun 非正整数的配额拒载() {
        val error = parseFailure(
            """{"id":"com.example.p","datasets":[{"key":"bills","schema":1,"retentionDays":0}]}""",
        )
        assertTrue(error.contains("retentionDays"), error)
    }

    @Test
    fun 配额必须为整数且不超过宿主上限() {
        assertTrue(
            parseFailure(
                """{"id":"com.example.p","datasets":[{"key":"bills","schema":1,"retentionDays":${DatasetLimits.MAX_RETENTION_DAYS + 1}}]}""",
            ).contains("retentionDays"),
        )
        assertTrue(
            parseFailure(
                """{"id":"com.example.p","datasets":[{"key":"bills","schema":1,"maxRecords":${DatasetLimits.MAX_DATASET_RECORDS + 1}}]}""",
            ).contains("maxRecords"),
        )
        assertTrue(
            parseFailure(
                """{"id":"com.example.p","datasets":[{"key":"bills","schema":1,"maxRecordBytes":${DatasetLimits.MAX_DATASET_RECORD_BYTES + 1}}]}""",
            ).contains("maxRecordBytes"),
        )
        assertTrue(
            parseFailure(
                """{"id":"com.example.p","datasets":[{"key":"bills","schema":1,"retentionDays":1.5}]}""",
            ).contains("整数"),
        )
    }

    @Test
    fun schema缺失或非正拒载() {
        assertTrue(
            parseFailure("""{"id":"com.example.p","datasets":[{"key":"bills"}]}""").contains("schema"),
        )
        assertTrue(
            parseFailure("""{"id":"com.example.c","consumes":[{"provider":"a","key":"b","schema":0}]}""")
                .contains("schema"),
        )
    }

    @Test
    fun consumes的provider含冒号拒载() {
        val error = parseFailure(
            """{"id":"com.example.c","consumes":[{"provider":"a:b","key":"bills","schema":1}]}""",
        )
        assertTrue(error.contains("provider"), error)
    }

    private fun parseFailure(json: String): String {
        val result = JsPluginManifest.parseDetailed(json)
        assertTrue(result is ParseResult.Failure, "期望拒载，实际解析成功")
        return result.reason
    }
}
