package com.lifeboard.shared.plugin.js

import com.lifeboard.shared.platform.SettingsStore
import com.lifeboard.shared.plugin.PluginTrustStore
import com.lifeboard.shared.plugin.fs.DesktopPluginFileSystem
import java.io.File
import java.nio.file.Files
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream
import kotlinx.coroutines.runBlocking
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * Android / 共享层任务运行时隔离测试。
 *
 * 交互代码改动模块全局变量后启动任务，`taskStep` 必须在独立运行时里看到初始状态；
 * 任务结束后交互运行时状态保持不变，且任务表正常收尾。
 */
class TaskRuntimeIsolationTest {
    private val directory = Files.createTempDirectory("task-isolation-").toFile()
    private val fileSystem = DesktopPluginFileSystem(File(directory, "fs"))
    private val trust = PluginTrustStore(MemorySettings())

    @AfterTest
    fun cleanup() {
        directory.deleteRecursively()
    }

    private class RecordingBridge : PluginTaskBridge {
        val finishes = mutableListOf<Pair<Long, String?>>()
        @Volatile
        var sequence = 0L

        override fun start(title: String, detail: String, pluginId: String): Long = ++sequence
        override fun progress(id: Long, detail: String) = Unit
        override fun finish(id: Long, detail: String?, error: String?) {
            finishes += id to detail
        }

        override fun cancelled(id: Long): Boolean = false
    }

    @Test
    fun taskStepRunsOnSeparateRuntimeFromInteractiveCalls() = runBlocking {
        val bridge = RecordingBridge()
        val loader = JsPluginLoader(fileSystem, trust, taskBridge = bridge)
        try {
            val entry = loadIsolationPlugin(loader)
            val context = FakePluginContext(
                "test.task.isolation",
                File(directory, "data").apply { mkdirs() },
            )

            assertEquals("mutated", actionMessage(entry.plugin.onAction(context, "mutate", null)))
            assertEquals("state=changed", actionMessage(entry.plugin.onAction(context, "probe", null)))

            val started = entry.plugin.onAction(context, "start", null)
            assertTrue(started is com.lifeboard.plugin.api.ActionResult.ShowMessage)
            val deadline = System.currentTimeMillis() + 5_000
            while (bridge.finishes.isEmpty() && System.currentTimeMillis() < deadline) {
                Thread.sleep(20)
            }
            assertTrue(bridge.finishes.isNotEmpty(), "任务应在超时内完成")
            assertTrue(
                bridge.finishes.single().second.orEmpty().contains("state=fresh"),
                "taskStep 必须运行在独立运行时里，实际：${bridge.finishes}",
            )
            // 任务结束后交互运行时仍是它自己的状态，没有被任务运行时替换或重置
            assertEquals("state=changed", actionMessage(entry.plugin.onAction(context, "probe", null)))
        } finally {
            loader.closeAll()
        }
    }

    private fun actionMessage(result: com.lifeboard.plugin.api.ActionResult): String {
        assertTrue(result is com.lifeboard.plugin.api.ActionResult.ShowMessage, "实际：$result")
        return (result as com.lifeboard.plugin.api.ActionResult.ShowMessage).text
    }

    private fun loadIsolationPlugin(loader: JsPluginLoader): JsLoadedPlugin {
        val source = """
            let state = 'fresh';
            export function onAction(actionId) {
                if (actionId === 'mutate') {
                    state = 'changed';
                    return { type: 'showMessage', text: 'mutated' };
                }
                if (actionId === 'start') {
                    ctx.task.run({ kind: 'isolation', title: '隔离测试', budgetMs: 1000 });
                    return { type: 'showMessage', text: 'started' };
                }
                return { type: 'showMessage', text: 'state=' + state };
            }
            export function taskStep(request) {
                return { done: 1, finished: true, message: 'state=' + state };
            }
        """.trimIndent()
        val manifest = """{
            "id":"test.task.isolation", "name":"Task isolation", "version":"1.0.0",
            "versionCode":1, "apiVersion":2, "entry":"main.js", "metrics":[]
        }""".trimIndent()
        ZipOutputStream(File(fileSystem.pluginsRoot(), "isolation.jsplugin").outputStream()).use { zip ->
            mapOf("manifest.json" to manifest, "main.js" to source).forEach { (name, body) ->
                zip.putNextEntry(ZipEntry(name))
                zip.write(body.toByteArray())
                zip.closeEntry()
            }
        }
        loader.scan()
        trust.trust(loader.pendingPlugins().single().identity!!)
        return loader.scan().single()
    }

    private class MemorySettings : SettingsStore {
        private val values = mutableMapOf<String, Any>()
        override fun getString(key: String, default: String) = values[key] as? String ?: default
        override fun getInt(key: String, default: Int) = values[key] as? Int ?: default
        override fun getLong(key: String, default: Long) = values[key] as? Long ?: default
        override fun getBoolean(key: String, default: Boolean) = values[key] as? Boolean ?: default
        override fun putString(key: String, value: String) { values[key] = value }
        override fun putInt(key: String, value: Int) { values[key] = value }
        override fun putLong(key: String, value: Long) { values[key] = value }
        override fun putBoolean(key: String, value: Boolean) { values[key] = value }
        override fun remove(key: String) { values.remove(key) }
        override fun contains(key: String) = values.containsKey(key)
    }
}
