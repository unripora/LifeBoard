package com.lifeboard.shared.plugin.js

import com.lifeboard.shared.db.DatabaseDriverFactory
import com.lifeboard.shared.db.LifeBoardDb
import com.lifeboard.shared.plugin.json.PluginJsonObject
import com.lifeboard.shared.repository.DatasetGrantRequest
import com.lifeboard.shared.repository.DatasetLimits
import com.lifeboard.shared.repository.DatasetPublishRecord
import com.lifeboard.shared.repository.DatasetPublishRequest
import com.lifeboard.shared.repository.DatasetStore
import com.lifeboard.shared.repository.DatasetWriteMode
import com.lifeboard.shared.repository.sqldelight.SqldelightDatasetStore
import kotlinx.coroutines.runBlocking
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * `ctx.dataset.*` 的参数校验与错误码测试。
 *
 * 存储语义由 `DatasetStoreTest` 覆盖；这里只关心「桥接层有没有把不该放行的请求放行」。
 */
class JsDatasetBridgeTest {

    private val db = LifeBoardDb(DatabaseDriverFactory(migrate = true).create(":memory:"))
    private val store: DatasetStore = SqldelightDatasetStore(db)

    private val consumer = "com.lifeboard.plugin.consumer"
    private val provider = "com.lifeboard.plugin.provider"

    private val declarations = listOf(
        JsDatasetDeclaration(
            key = "bills",
            schema = 1,
            displayName = "账单流水",
            maxRecords = 100,
            maxRecordBytes = 256,
        ),
    )
    private val consumptions = listOf(
        JsDatasetConsumption(provider = provider, key = "bills", schema = 1),
    )

    /** 授权白名单：默认允许读取 provider/bills */
    private var granted = true

    private fun bridge(
        instance: String = "",
        declarations: List<JsDatasetDeclaration> = this.declarations,
        consumptions: List<JsDatasetConsumption> = this.consumptions,
        withGrantChecker: Boolean = true,
    ): JsDatasetBridge = JsDatasetBridge(
        store = store,
        pluginIdProvider = { consumer },
        instanceIdProvider = { instance },
        declarationsProvider = { declarations },
        consumptionsProvider = { consumptions },
        grantChecker = if (!withGrantChecker) {
            null
        } else {
            { request: DatasetGrantRequest -> granted }
        },
    )

    /** 直接走 store 造数，模拟 provider 已发布 */
    private fun seed(instance: String = "", records: List<Pair<String, String>>) {
        runBlocking {
            store.publish(
                DatasetPublishRequest(
                    providerPluginId = provider,
                    providerInstanceId = instance,
                    datasetKey = "bills",
                    schemaVersion = 1,
                    mode = DatasetWriteMode.UPSERT,
                    cursor = "",
                    records = records.map { DatasetPublishRecord(it.first, 0L, it.second) },
                    maxRecords = DatasetLimits.DEFAULT_MAX_RECORDS,
                    maxRecordBytes = DatasetLimits.DEFAULT_MAX_RECORD_BYTES,
                ),
            )
        }
    }

    private fun publishJson(b: JsDatasetBridge, body: String): String =
        b.invoke("ctx.dataset.publish", "[$body]")

    private fun queryJson(b: JsDatasetBridge, body: String): String =
        b.invoke("ctx.dataset.query", "[$body]")

    @Test
    fun 发布未声明数据集被拒() {
        val result = publishJson(
            bridge(),
            """{"key":"unknown","schema":1,"records":[{"id":"a","data":{"n":1}}]}""",
        )
        assertTrue(result.contains("DATASET_NOT_DECLARED"), result)
    }

    @Test
    fun 发布_schema_不一致被拒() {
        val result = publishJson(
            bridge(),
            """{"key":"bills","schema":2,"records":[{"id":"a","data":{"n":1}}]}""",
        )
        assertTrue(result.contains("DATASET_SCHEMA_MISMATCH"), result)
    }

    @Test
    fun 发布成功返回计数与_lastSeq() {
        val result = publishJson(
            bridge(),
            """{"key":"bills","schema":1,"records":[{"id":"a","at":1,"data":{"n":1}}]}""",
        )
        val json = PluginJsonObject(result)
        assertEquals(1, json.optInt("accepted"))
        assertEquals(0, json.optInt("rejected"))
        assertEquals(1L, json.optLong("lastSeq"))
    }

    @Test
    fun 发布归属由上下文绑定_不接受_pluginId_参数() {
        // 即使请求里塞了 providerPluginId，也只写到消费者自己名下
        val result = publishJson(
            bridge(),
            """{"key":"bills","schema":1,"providerPluginId":"evil","records":[{"id":"a","data":1}]}""",
        )
        val json = PluginJsonObject(result)
        assertEquals(1, json.optInt("accepted"))

        // 消费者查询自己要授权；provider 名下仍是空的
        assertTrue(
            runBlocking { store.info(provider, "", "bills") } == null,
            "不应写到别的插件名下",
        )
    }

    @Test
    fun 读取未在_consumes_声明的数据集被拒() {
        val result = queryJson(
            bridge(consumptions = emptyList()),
            """{"provider":"$provider","key":"bills","schema":1}""",
        )
        assertTrue(result.contains("DATASET_NOT_DECLARED"), result)
    }

    @Test
    fun 未授权时返回_NOT_GRANTED() {
        seed(records = listOf("a" to "1"))
        granted = false
        val result = queryJson(bridge(), """{"provider":"$provider","key":"bills","schema":1}""")
        assertTrue(result.contains("DATASET_NOT_GRANTED"), result)
    }

    @Test
    fun 授权体系未装配时一律拒绝() {
        seed(records = listOf("a" to "1"))
        val result = queryJson(
            bridge(withGrantChecker = false),
            """{"provider":"$provider","key":"bills","schema":1}""",
        )
        assertTrue(result.contains("DATASET_NOT_GRANTED"), result)
    }

    @Test
    fun 授权后能读到数据且_data_是对象() {
        seed(records = listOf("a" to """{"amount":12}"""))

        val result = queryJson(bridge(), """{"provider":"$provider","key":"bills","schema":1}""")
        val json = PluginJsonObject(result)
        val records = json.optJSONArray("records")!!
        assertEquals(1, records.length())

        val first = records.optJSONObject(0)!!
        assertEquals("a", first.optString("id"))
        assertEquals(1L, first.optLong("seq"))
        assertEquals(12.0, first.optJSONObject("data")!!.optDouble("amount"))
        assertEquals("", json.optString("providerInstanceId"))
    }

    @Test
    fun 读取_schema_不一致被拒() {
        val result = queryJson(bridge(), """{"provider":"$provider","key":"bills","schema":9}""")
        assertTrue(result.contains("DATASET_SCHEMA_MISMATCH"), result)
    }

    @Test
    fun provider_未发布时返回_NOT_FOUND() {
        val result = queryJson(bridge(), """{"provider":"$provider","key":"bills","schema":1}""")
        assertTrue(result.contains("DATASET_NOT_FOUND"), result)
    }

    @Test
    fun 多实例且未指定时返回_INSTANCE_AMBIGUOUS() {
        seed(instance = "inst_1", records = listOf("a" to "1"))
        seed(instance = "inst_2", records = listOf("b" to "2"))

        val result = queryJson(bridge(), """{"provider":"$provider","key":"bills","schema":1}""")
        assertTrue(result.contains("DATASET_INSTANCE_AMBIGUOUS"), result)
    }

    @Test
    fun 只有一个实例时自动选中() {
        seed(instance = "inst_1", records = listOf("a" to "1"))

        val result = queryJson(bridge(), """{"provider":"$provider","key":"bills","schema":1}""")
        val json = PluginJsonObject(result)
        assertEquals("inst_1", json.optString("providerInstanceId"))
        assertEquals(1, json.optJSONArray("records")!!.length())
    }

    @Test
    fun 显式指定实例后能读取() {
        seed(instance = "inst_1", records = listOf("a" to "1"))
        seed(instance = "inst_2", records = listOf("b" to "2"))

        val result = queryJson(
            bridge(),
            """{"provider":"$provider","key":"bills","schema":1,"instanceId":"inst_2"}""",
        )
        val json = PluginJsonObject(result)
        assertEquals("inst_2", json.optString("providerInstanceId"))
        assertEquals("b", json.optJSONArray("records")!!.optJSONObject(0)!!.optString("id"))
    }

    @Test
    fun 超过单批上限整体报错() {
        val records = (0 until DatasetLimits.MAX_PUBLISH_RECORDS + 1)
            .joinToString(",") { """{"id":"r$it","data":1}""" }
        val result = publishJson(bridge(), """{"key":"bills","schema":1,"records":[$records]}""")
        assertTrue(result.contains("DATASET_BATCH_TOO_LARGE"), result)
    }

    @Test
    fun 缺少_data_报参数错误() {
        val result = publishJson(
            bridge(),
            """{"key":"bills","schema":1,"records":[{"id":"a"}]}""",
        )
        assertTrue(result.contains("DATASET_INVALID_ARGUMENT"), result)
    }
}
