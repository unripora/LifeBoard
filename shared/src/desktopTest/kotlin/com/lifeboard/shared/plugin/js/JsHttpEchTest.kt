package com.lifeboard.shared.plugin.js

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

class JsHttpEchTest {
    private fun envelope(
        status: Int = 200,
        headers: List<Pair<String, String>> = listOf("content-type" to "application/json"),
        body: String = """{"ok":true}""",
        echAccepted: Boolean = true,
    ): String {
        val headersJson = headers.joinToString(",") { (k, v) -> """["$k","$v"]""" }
        val body64 = java.util.Base64.getEncoder().encodeToString(body.toByteArray())
        return """{"ok":true,"result":{"status":$status,"headers":[$headersJson],"bodyBase64":"$body64","truncated":false,"httpVersion":"2.0","echApplied":true,"echAccepted":$echAccepted,"finalUrl":"https://example.org/"}}"""
    }

    private class FakeTransport(private val replies: MutableList<String>) : PluginEchTransport {
        val sent = mutableListOf<String>()
        override fun send(requestJson: String): String {
            sent += requestJson
            return replies.removeAt(0)
        }

        override fun resolveHost(dohEndpoint: String, host: String, echQueryName: String?, timeoutMs: Long) =
            """{"ok":true,"result":{"addressCount":2}}"""
    }

    private fun withBridge(block: (JsHttpBridge, JsPluginRuntime) -> Unit) {
        val runtime = JsPluginRuntime.create("ech-test")
        val bridge = JsHttpBridge(runtime, { "t" })
        try {
            block(bridge, runtime)
        } finally {
            bridge.cancelAll()
            runtime.close()
        }
    }

    @Test
    fun echRequestGoesThroughTransportAndReportsRoute() = withBridge { bridge, _ ->
        val transport = FakeTransport(mutableListOf(envelope()))
        val session = JsHttpSessionRegistry().create("", null, true).session
        val request = bridge.buildRequest("GET", "https://example.org/a", null, null)
        val result = bridge.executeEch(
            transport, "GET", request, session,
            PluginNetworkProfile("p", 2, "ech", dohUrl = "https://dns.example/dns-query", echQueryName = "cloudflare-ech.com"),
            "https://dns.example/dns-query", follow = true, deadlineNanos = null,
        )
        assertEquals(1, transport.sent.size)
        val payload = Json.parseToJsonElement(transport.sent[0]).jsonObject
        assertEquals("https://dns.example/dns-query", payload.getValue("dohEndpoint").jsonPrimitive.content)
        assertEquals("cloudflare-ech.com", payload.getValue("echQueryName").jsonPrimitive.content)
        assertEquals("https://example.org/a", payload.getValue("url").jsonPrimitive.content)
        val json = Json.parseToJsonElement(result).jsonObject
        assertEquals("200", json.getValue("status").jsonPrimitive.content)
        assertEquals("ech", json.getValue("dnsMode").jsonPrimitive.content)
        assertEquals("true", json.getValue("echAccepted").jsonPrimitive.content)
        assertEquals("p", json.getValue("networkProfileId").jsonPrimitive.content)
        assertEquals("2", json.getValue("networkProfileRevision").jsonPrimitive.content)
        assertEquals("""{"ok":true}""", json.getValue("body").jsonPrimitive.content)
    }

    @Test
    fun echRedirectKeepsCookiesInSessionJar() = withBridge { bridge, _ ->
        val transport = FakeTransport(
            mutableListOf(
                envelope(302, listOf("location" to "/next", "set-cookie" to "sid=abc; Path=/")),
                envelope(200, body = "done"),
            ),
        )
        val session = JsHttpSessionRegistry().create("", null, true).session
        val request = bridge.buildRequest("GET", "https://example.org/start", null, null)
        val result = bridge.executeEch(
            transport, "GET", request, session,
            PluginNetworkProfile("p", 1, "ech", dohUrl = "https://dns.example/dns-query"),
            "https://dns.example/dns-query", follow = true, deadlineNanos = null,
        )
        assertEquals(2, transport.sent.size)
        val second = Json.parseToJsonElement(transport.sent[1]).jsonObject
        assertEquals("https://example.org/next", second.getValue("url").jsonPrimitive.content)
        val headers = second.getValue("headers").jsonArray.map {
            val pair = it.jsonArray
            pair[0].jsonPrimitive.content to pair[1].jsonPrimitive.content
        }
        assertTrue(headers.any { it.first == "Cookie" && it.second.contains("sid=abc") }, "headers=$headers")
        assertEquals("done", Json.parseToJsonElement(result).jsonObject.getValue("body").jsonPrimitive.content)
    }

    @Test
    fun echFailureCarriesClassification() = withBridge { bridge, _ ->
        val transport = FakeTransport(mutableListOf("""{"ok":false,"kind":"dns","message":"解析失败"}"""))
        val session = JsHttpSessionRegistry().create("", null, true).session
        val request = bridge.buildRequest("POST", "https://example.org/", "x", null)
        val failure = assertFailsWith<Exception> {
            bridge.executeEch(
                transport, "POST", request, session,
                PluginNetworkProfile("p", 1, "ech", dohUrl = "https://dns.example/dns-query"),
                "https://dns.example/dns-query", follow = false, deadlineNanos = null,
            )
        }
        assertEquals("解析失败", failure.message)
    }

    @Test
    fun echBridgeRejectsMissingTransportAndDohEndpoint() {
        val runtime = JsPluginRuntime.create("ech-no-transport")
        val raw = """{"schema":1,"defaultId":"e","profiles":[{"id":"e","revision":1,"name":"ech","mode":"ech","dohUrl":"https://dns.example/dns-query"}],"bindings":{}}"""
        val bridge = JsHttpBridge(runtime, { "t" }, networkProfilesProvider = { raw }, echTransport = object : PluginEchTransport {
            override fun send(requestJson: String) = """{"ok":false,"kind":"other","message":"x"}"""
            override fun resolveHost(dohEndpoint: String, host: String, echQueryName: String?, timeoutMs: Long) = "{}"
        })
        try {
            val denied = bridge.invoke("ctx.http.get", """["https://example.org/",{"doh":"ech"}]""")
            assertTrue(denied.contains("ECH 仅允许白名单内的 HTTPS 域名"), "实际：$denied")
        } finally {
            bridge.cancelAll()
            runtime.close()
        }
    }
}
