package com.lifeboard.shared.plugin.js

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import java.io.IOException
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.ServerSocket
import java.net.ProxySelector
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotSame
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue

class PluginNetworkProfileTest {
    @Test
    fun sharedConfigCases() {
        val fixture = requireNotNull(javaClass.getResource("/network-profiles.json"))
        val cases = Json.parseToJsonElement(fixture.readText()).jsonArray
        assertTrue(cases.isNotEmpty())
        for (entry in cases) {
            val case = entry.jsonObject
            val label = case.getValue("label").jsonPrimitive.content
            val config = case.getValue("config").toString()
            val plugin = case.getValue("plugin").jsonPrimitive.content
            val expected = case.getValue("expected").jsonPrimitive.contentOrNull
            if (expected == "!invalid") {
                assertFailsWith<Exception>(label) { PluginNetworkProfile.select(config, plugin) }
            } else {
                assertEquals(expected, PluginNetworkProfile.select(config, plugin)?.id, label)
            }
        }
        assertNull(PluginNetworkProfile.select(null, "test"))
    }

    @Test
    fun changingPolicyRetiresPoolAndOverridesLegacyProxy() {
        val oldProxy = Proxy(Proxy.Type.HTTP, InetSocketAddress.createUnresolved("localhost", 12345))
        val base = OkHttpClient.Builder().proxy(oldProxy).build()
        val clients = PluginNetworkClients()
        val profile = PluginNetworkProfile("p", 1, "direct")
        assertSame(base, clients.apply(base, null))
        assertSame(oldProxy, clients.apply(base, profile.copy(mode = "legacy")).proxy)
        val system = clients.apply(base, profile.copy(mode = "system"))
        assertNull(system.proxy)
        assertSame(ProxySelector.getDefault(), system.proxySelector)
        assertSame(Proxy.NO_PROXY, clients.apply(base, profile.copy(mode = "cloudflare")).proxy)
        val direct = clients.apply(base, profile)
        assertSame(Proxy.NO_PROXY, direct.proxy)
        assertNotSame(base.connectionPool, direct.connectionPool)
        assertSame(direct.connectionPool, clients.apply(base, profile).connectionPool)
        assertNotSame(direct.connectionPool, clients.apply(base, profile.copy(revision = 2)).connectionPool)
        assertSame(base, clients.apply(base, null))
    }

    @Test
    fun manualAndDirectReachDifferentLocalResponders() {
        val base = OkHttpClient()
        val clients = PluginNetworkClients()
        MockWebServer().use { proxy ->
            MockWebServer().use { origin ->
                proxy.enqueue(MockResponse().setBody("代理"))
                origin.enqueue(MockResponse().setBody("直连"))
                val request = Request.Builder().url(origin.url("/route")).build()
                val manual = PluginNetworkProfile("p", 1, "manual", proxy.hostName, proxy.port)
                fun read(profile: PluginNetworkProfile) = clients.apply(base, profile)
                    .newCall(request).execute().use { it.body?.string() }
                assertEquals("代理", read(manual))
                assertEquals(0, origin.requestCount)
                assertEquals("直连", read(PluginNetworkProfile("p", 2, "direct")))
                assertEquals(1, proxy.requestCount)
                assertEquals(1, origin.requestCount)
            }
        }
    }

    @Test
    fun unreachableManualProxyFailsWithoutFallbackAndDirectRecovers() {
        MockWebServer().use { origin ->
            origin.enqueue(MockResponse().setBody("恢复"))
            val base = OkHttpClient()
            val clients = PluginNetworkClients()
            val deadPort = ServerSocket(0).use { it.localPort }
            val request = Request.Builder().url(origin.url("/recover")).build()
            val manual = PluginNetworkProfile("p", 1, "manual", "127.0.0.1", deadPort)
            assertFailsWith<IOException> {
                clients.apply(base, manual).newCall(request).execute().close()
            }
            assertEquals(0, origin.requestCount, "代理不可达时不能悄悄直连")
            val direct = PluginNetworkProfile("p", 2, "direct")
            clients.apply(base, direct).newCall(request).execute().use {
                assertEquals("恢复", it.body?.string())
            }
            assertEquals(1, origin.requestCount)
        }
    }

    @Test
    fun bridgeRejectsConflictAndInvalidConfigBeforeSending() {
        var raw = """{"schema":1,"defaultId":"d","profiles":[{"id":"d","revision":1,"name":"直连","mode":"direct"}],"bindings":{}}"""
        val runtime = JsPluginRuntime.create("test")
        val bridge = JsHttpBridge(runtime, { error("拒绝的请求不应分配令牌") }, networkProfilesProvider = { raw })
        try {
            val args = """["https://example.org/",{"doh":"cloudflare"}]"""
            assertTrue(bridge.invoke("ctx.http.get", args).contains("冲突"))
            raw = raw.replace("direct", "cloudflare")
            assertTrue(bridge.invoke("ctx.http.get", """["https://example.org/"]""").contains("白名单"))
            raw = ""
            assertTrue(bridge.invoke("ctx.http.get", args).contains("配置无效"))
        } finally {
            bridge.cancelAll()
            runtime.close()
        }
    }

    @Test
    fun publicSelectionExposesChosenProfileForHostEntry() {
        assertNull(selectPluginNetworkProfile(null, "a"))
        val raw = """{"schema":1,"defaultId":"s","bindings":{"a":"m"},"profiles":[
            {"id":"s","revision":1,"name":"系统","mode":"system"},
            {"id":"m","revision":3,"name":"手动","mode":"manual","host":"127.0.0.1","port":3128}]}"""
        val selected = requireNotNull(selectPluginNetworkProfile(raw, "a"))
        assertEquals("m", selected.id)
        assertEquals(3, selected.revision)
        assertEquals("manual", selected.mode)
        assertEquals("127.0.0.1", selected.host)
        assertEquals(3128, selected.port)
        assertEquals("s", selectPluginNetworkProfile(raw, "b")?.id)
        assertFailsWith<Exception> { selectPluginNetworkProfile("{", "a") }
    }
}
