package com.lifeboard.server.plugin.js

import android.content.Context
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import app.cash.sqldelight.db.SqlDriver
import com.lifeboard.plugin.api.ActionResult
import com.lifeboard.plugin.api.CredentialStore
import com.lifeboard.plugin.api.FetchResult
import com.lifeboard.plugin.api.MetricSample
import com.lifeboard.plugin.api.PluginContext
import com.lifeboard.shared.db.DatabaseDriverFactory
import com.lifeboard.shared.db.LifeBoardDb
import com.lifeboard.shared.plugin.PluginIdentity
import com.lifeboard.shared.plugin.PluginTrustStore
import com.lifeboard.shared.plugin.fs.AndroidPluginFileSystem
import com.lifeboard.shared.plugin.js.DatasetDeclarationDigest
import com.lifeboard.shared.plugin.js.JsPluginManifest
import com.lifeboard.shared.repository.DatasetGrantRecord
import com.lifeboard.shared.repository.DatasetGrantRequest
import com.lifeboard.shared.repository.sqldelight.SqldelightDatasetGrantStore
import com.lifeboard.shared.repository.sqldelight.SqldelightDatasetStore
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream
import com.lifeboard.shared.plugin.js.JsPluginLoader as SharedJsPluginLoader

/**
 * 数据集总线的**真机**端到端验证（M5.6）。
 *
 * 为什么要在设备上跑：QuickJS 是 native 库，桌面 JVM 单测用的是另一份 `.dll/.so`；
 * SQLDelight 在 Android 走框架自带的 SQLite（外键、事务语义与桌面 JDBC 不同）。
 * 「桌面测试全绿」不能替代「Android 上同样正确」。
 *
 * 覆盖范围：
 * - provider 发布 → consumer 未授权读取被拒（结构化错误码，不是空数组）
 * - 授权后按账号实例读取，且实例之间数据互不串
 * - 授权只对指定 consumer 生效（授权隔离）
 * - 撤销授权后立刻恢复拒绝
 * - consumes 声明的 schema 与调用参数不一致时报 `DATASET_SCHEMA_MISMATCH`
 *
 * 测试用自己的插件根目录、信任存储与数据库，不碰使用中的插件与数据。
 */
@RunWith(AndroidJUnit4::class)
class JsDatasetBusDeviceTest {

    private lateinit var app: Context
    private lateinit var root: File
    private lateinit var driver: SqlDriver
    private lateinit var db: LifeBoardDb
    private lateinit var datasetStore: SqldelightDatasetStore
    private lateinit var grantStore: SqldelightDatasetGrantStore
    private lateinit var trustStore: PluginTrustStore
    private lateinit var loader: SharedJsPluginLoader
    private lateinit var providerManifest: JsPluginManifest

    @Before
    fun setUp() {
        app = InstrumentationRegistry.getInstrumentation().targetContext

        root = File(app.cacheDir, "dataset-bus-it").apply {
            deleteRecursively()
            mkdirs()
        }
        app.deleteDatabase(DB_NAME)

        db = LifeBoardDb(DatabaseDriverFactory(app).create(DB_NAME).also { driver = it })
        datasetStore = SqldelightDatasetStore(db)
        grantStore = SqldelightDatasetGrantStore(db)

        // 独立命名空间：不读也不写用户正在使用的插件信任记录
        trustStore = PluginTrustStore(
            com.lifeboard.server.platform.AndroidSettingsStore(app, TRUST_SETTINGS),
        )
        trustStore.revokeAll()

        loader = SharedJsPluginLoader(
            fileSystem = AndroidPluginFileSystem(root),
            trustStore = trustStore,
            datasetStore = datasetStore,
            datasetGrantStore = grantStore,
        )

        // provider：声明 datasets，fetch 时把两条账目写进数据集
        val providerArchive = writePackage(
            PROVIDER,
            providerManifestJson(),
            """
            export function fetch(date) {
              ctx.dataset.publish({
                key: 'bills',
                schema: 1,
                records: [
                  { id: date + ':b1', at: 1, data: { amount: 18 } },
                  { id: date + ':b2', at: 2, data: { amount: 20 } },
                ],
              });
              return [];
            }
            export function health() { return { state: 'healthy' }; }
            """.trimIndent(),
        )
        // consumer：onAction 里查询，把结果或错误码塞进提示文案
        val consumerScript = """
            function query(schema, instance) {
              const page = ctx.dataset.query({
                provider: '$PROVIDER',
                key: 'bills',
                schema: schema,
                instanceId: instance,
                afterSeq: 0,
                limit: 50,
              });
              return 'OK:' + page.records.length + ':' +
                page.records.map(function (row) { return row.id; }).join('|');
            }
            export function fetch() { return []; }
            export function onAction(actionId) {
              try {
                if (actionId.indexOf('schema:') === 0) {
                  return { type: 'showMessage', text: query(Number(actionId.substring(7)), '') };
                }
                const at = actionId.indexOf(':');
                const instance = at >= 0 ? actionId.substring(at + 1) : '';
                return { type: 'showMessage', text: query(1, instance) };
              } catch (e) {
                return { type: 'showMessage', text: 'ERR:' + String(e) };
              }
            }
        """.trimIndent()
        val consumerA = writePackage(CONSUMER_A, consumerManifestJson(CONSUMER_A), consumerScript)
        val consumerB = writePackage(CONSUMER_B, consumerManifestJson(CONSUMER_B), consumerScript)

        listOf(providerArchive, consumerA, consumerB).forEach { trust(it) }

        val loaded = loader.scan()
        assertEquals(
            "两个消费者 + 一个提供方都应加载；broken=${loader.brokenPlugins()} " +
                "pending=${loader.pendingPlugins()}",
            3,
            loaded.size,
        )
        assertTrue("不应有损坏包：${loader.brokenPlugins()}", loader.brokenPlugins().isEmpty())
        assertTrue("不应有等待信任的包", loader.pendingPlugins().isEmpty())

        providerManifest = JsPluginManifest.parse(providerManifestJson())
            ?: error("provider manifest 解析失败")
    }

    @After
    fun tearDown() {
        loader.closeAll()
        trustStore.revokeAll()
        root.deleteRecursively()
        driver.close()
        app.deleteDatabase(DB_NAME)
    }

    // ---------- 用例 ----------

    @Test
    fun 未授权时读取给出结构化错误码() {
        publish(instance = "inst_1", date = "2026-12-01")

        val result = consumerQuery(CONSUMER_A, "query:inst_1")
        assertTrue("未授权必须拒绝，实际：$result", result.contains("DATASET_NOT_GRANTED"))
    }

    @Test
    fun 授权后可读取且按账号实例隔离() {
        publish(instance = "inst_1", date = "2026-12-01")
        publish(instance = "inst_2", date = "2026-12-02")

        grant(consumer = CONSUMER_A, instance = "inst_1")

        // 已授权的实例：读到自己那两条
        val first = consumerQuery(CONSUMER_A, "query:inst_1")
        assertEquals("OK:2:2026-12-01:b1|2026-12-01:b2", first)

        // 未授权的实例：即便数据存在也必须拒绝（授权按实例绑定）
        val second = consumerQuery(CONSUMER_A, "query:inst_2")
        assertTrue("未授权的实例必须拒绝，实际：$second", second.contains("DATASET_NOT_GRANTED"))

        // 授权第二个实例后能读到它自己的数据，两条互不串
        grant(consumer = CONSUMER_A, instance = "inst_2")
        val secondGranted = consumerQuery(CONSUMER_A, "query:inst_2")
        assertEquals("OK:2:2026-12-02:b1|2026-12-02:b2", secondGranted)
    }

    @Test
    fun 授权只对指定_consumer_生效() {
        publish(instance = "inst_1", date = "2026-12-03")
        grant(consumer = CONSUMER_A, instance = "inst_1")

        val grantedForA = consumerQuery(CONSUMER_A, "query:inst_1")
        assertTrue("A 已授权应能读，实际：$grantedForA", grantedForA.startsWith("OK:2:"))

        val deniedForB = consumerQuery(CONSUMER_B, "query:inst_1")
        assertTrue("授权不该泄漏给 B，实际：$deniedForB", deniedForB.contains("DATASET_NOT_GRANTED"))
    }

    @Test
    fun 撤销授权后立即恢复拒绝() {
        publish(instance = "inst_1", date = "2026-12-04")
        grant(consumer = CONSUMER_A, instance = "inst_1")
        assertTrue(consumerQuery(CONSUMER_A, "query:inst_1").startsWith("OK:2:"))

        runBlocking {
            grantStore.revoke(
                consumerPluginId = CONSUMER_A,
                providerPluginId = PROVIDER,
                providerInstanceId = "inst_1",
                datasetKey = "bills",
                schemaVersion = 1,
            )
        }

        val afterRevoke = consumerQuery(CONSUMER_A, "query:inst_1")
        assertTrue("撤销后必须立刻拒绝，实际：$afterRevoke", afterRevoke.contains("DATASET_NOT_GRANTED"))
    }

    @Test
    fun 查询_schema_与声明不一致被拒() {
        publish(instance = "", date = "2026-12-05")
        grant(consumer = CONSUMER_A, instance = "")

        // consumes 声明的是 schema 1，调用时传 2：必须在授权判定之前就被挡下
        val mismatch = consumerQuery(CONSUMER_A, "schema:2")
        assertTrue("应报 schema 不匹配，实际：$mismatch", mismatch.contains("DATASET_SCHEMA_MISMATCH"))
    }

    // ---------- 辅助 ----------

    private fun publish(instance: String, date: String) {
        val plugin = loader.find(PROVIDER)?.plugin ?: error("provider 未加载")
        val result = runBlocking { plugin.fetch(TestContext(PROVIDER, instance), date) }
        assertTrue("provider 发布不应失败：$result", result is FetchResult.Success)
    }

    private fun consumerQuery(consumerId: String, action: String): String {
        val plugin = loader.find(consumerId)?.plugin ?: error("$consumerId 未加载")
        val outcome = runBlocking {
            plugin.onAction(TestContext(consumerId, ""), action)
        }
        val message = outcome as? ActionResult.ShowMessage
        assertNotNull("onAction 应返回提示文案，实际：$outcome", message)
        return message!!.text
    }

    private fun grant(consumer: String, instance: String) {
        val declaration = providerManifest.datasets.single()
        val digest = DatasetDeclarationDigest.of(PROVIDER, declaration)
        runBlocking {
            grantStore.grant(
                DatasetGrantRecord(
                    consumerPluginId = consumer,
                    providerPluginId = PROVIDER,
                    providerInstanceId = instance,
                    datasetKey = "bills",
                    schemaVersion = 1,
                    declarationDigest = digest,
                    grantedAt = System.currentTimeMillis(),
                ),
            )
        }
        // 授权确实生效：避免后续用例把「一直未授权」误判成「授权失效」
        assertTrue(
            "授权写入后应立即有效",
            runBlocking {
                grantStore.isGranted(
                    DatasetGrantRequest(consumer, PROVIDER, instance, "bills", 1),
                    digest,
                )
            },
        )
    }

    private fun writePackage(fileName: String, manifest: String, entry: String): File {
        // 加载器只扫描 `.jsplugin` 后缀，少写后缀会得到「一个包都没扫到」
        val file = File(AndroidPluginFileSystem(root).pluginsRoot(), "$fileName.jsplugin")
        ZipOutputStream(file.outputStream()).use { zip ->
            zip.putNextEntry(ZipEntry("manifest.json"))
            zip.write(manifest.toByteArray())
            zip.closeEntry()
            zip.putNextEntry(ZipEntry("main.js"))
            zip.write(entry.toByteArray())
            zip.closeEntry()
        }
        return file
    }

    private fun trust(archive: File) {
        val info = JsPluginInstallService.readPackageInfo(app, archive)
            ?: error("测试包无法解析：${archive.name}")
        val signal: PluginIdentity = info.identity
        trustStore.trust(signal)
    }

    private fun providerManifestJson(): String =
        """
        {
          "id": "$PROVIDER",
          "name": "数据集提供方",
          "version": "1.0.0",
          "versionCode": 1,
          "apiVersion": 1,
          "entry": "main.js",
          "lifecycle": "onDemand",
          "requires": ["ctx.dataset"],
          "metrics": [{"key": "bills", "bucket": "COUNT", "name": "账单"}],
          "datasets": [{"key": "bills", "schema": 1, "displayName": "账单"}]
        }
        """.trimIndent()

    private fun consumerManifestJson(id: String): String =
        """
        {
          "id": "$id",
          "name": "数据集使用方",
          "version": "1.0.0",
          "versionCode": 1,
          "apiVersion": 1,
          "entry": "main.js",
          "lifecycle": "onDemand",
          "requires": ["ctx.dataset"],
          "metrics": [{"key": "read", "bucket": "COUNT", "name": "读取次数"}],
          "consumes": [{"provider": "$PROVIDER", "key": "bills", "schema": 1}]
        }
        """.trimIndent()

    private companion object {
        const val PROVIDER = "js.test.dataset.provider"
        const val CONSUMER_A = "js.test.dataset.consumer.a"
        const val CONSUMER_B = "js.test.dataset.consumer.b"
        const val DB_NAME = "dataset-bus-it.db"
        const val TRUST_SETTINGS = "plugin_trust_dataset_it"
    }
}

/** 只满足数据集桥需要的上下文：插件 id、账号实例与空的凭据/文件实现。 */
private class TestContext(
    override val pluginId: String,
    override val instanceId: String,
) : PluginContext {

    override val credentials = object : CredentialStore {
        private val map = mutableMapOf<String, String>()

        override suspend fun get(slot: String): String? = map[slot]

        override suspend fun put(slot: String, value: String) {
            map[slot] = value
        }

        override suspend fun remove(slot: String) {
            map.remove(slot)
        }

        override suspend fun clear() {
            map.clear()
        }
    }

    override val filesDirPath: String =
        File("${System.getProperty("java.io.tmpdir")}", "dataset-bus-it/$pluginId").apply {
            mkdirs()
        }.absolutePath

    override suspend fun recentMetrics(metricKey: String, days: Int): List<MetricSample> = emptyList()
}
