package com.lifeboard.app.web

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.TimeUnit

/**
 * 真机/模拟器上验证外站沉浸页的跨进程最小闭环：
 * 打开 → 远程页面读取 → 同源取数通道 → 关闭事件回主进程。
 */
@RunWith(AndroidJUnit4::class)
class RemoteSurfaceIpcTest {

    @Test
    fun openReadFetchAndCloseCrossProcessSurface() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        RemoteSurfaceClient.init(context)
        val port = InstrumentationRegistry.getArguments().getString("proxyPort")?.toIntOrNull()
        val options = SurfaceLaunchOptions(
            proxyMode = if (port != null) "manual" else "system",
            proxyHost = if (port != null) "10.0.2.2" else null,
            proxyPort = port,
            profileName = "stestprofile",
        )
        val closed = CompletableDeferred<String>()
        val off = SiteSurfaceActivity.addClosedListener { pluginId -> closed.complete(pluginId) }
        try {
            assertTrue(
                "无法向独立进程发送打开请求",
                RemoteSurfaceClient.open(
                    "test.plugin",
                    "default",
                    "https://example.com/?lb=android-ipc-test",
                    "",
                    options,
                ),
            )

            // <title> 位于 <head>，不能从 body 内部查询；直接以 title 为根节点取文本
            val spec = """{"selector":"title","limit":1,"fields":{"text":{}}}"""
            var payload: String? = null
            val deadline = System.currentTimeMillis() + TimeUnit.SECONDS.toMillis(60)
            while (System.currentTimeMillis() < deadline) {
                val result = CompletableDeferred<Pair<Boolean, String?>>()
                val accepted = RemoteSurfaceClient.readActive("test.plugin", spec) { ok, data ->
                    result.complete(ok to data)
                }
                if (!accepted) {
                    Thread.sleep(500)
                    continue
                }
                val pair = runCatching { withTimeout(8_000) { result.await() } }.getOrNull()
                val data = pair?.second
                if (pair?.first == true && data != null && data.contains("Example Domain")) {
                    payload = data
                    break
                }
                Thread.sleep(500)
            }
            assertNotNull("独立进程外站页面未在超时内加载出标题", payload)

            val fetch = RemoteSurfaceClient.fetchJsonSuspend(
                "test.plugin",
                "https://example.com/",
                options,
            )
            assertTrue("取数通道应返回宿主信封：$fetch", fetch.contains("\"ok\""))

            assertTrue("关闭命令发送失败", RemoteSurfaceClient.close())
            assertEquals("test.plugin", withTimeout(15_000) { closed.await() })
        } finally {
            off()
        }
    }
}
