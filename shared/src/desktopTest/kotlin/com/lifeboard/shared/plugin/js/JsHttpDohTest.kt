package com.lifeboard.shared.plugin.js

import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.UnknownHostException
import java.util.concurrent.TimeUnit
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNotSame
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue

class JsHttpDohTest {
    private val target = "example.org"
    private val url = "https://example.org/path?private=yes".toHttpUrl()

    @Test
    fun cloudflareUsesOnlyOriginalDomainAndAaaaRecords() {
        val server = MockWebServer()
        server.enqueue(MockResponse().setBody(
            """{"Status":0,"Answer":[{"type":5,"data":"alias.example.org."},{"type":1,"data":"192.0.2.4"}]}""",
        ))
        server.enqueue(MockResponse().setBody(
            """{"Status":0,"Answer":[{"type":28,"data":"2001:db8::2"}]}""",
        ))
        server.start()
        try {
            val dns = CloudflareJsonDns(target, endpoint = server.url("/dns-query"))
            val result = dns.lookup(target)
            assertEquals(listOf(4, 16), result.map { it.address.size })
            assertEquals("192.0.2.4", result.first().hostAddress)
            listOf("A", "AAAA").forEach { type ->
                val request = assertNotNull(server.takeRequest(1, TimeUnit.SECONDS))
                assertEquals("GET", request.method)
                assertEquals("/dns-query", request.requestUrl?.encodedPath)
                assertEquals(target, request.requestUrl?.queryParameter("name"))
                assertEquals(type, request.requestUrl?.queryParameter("type"))
                assertEquals("application/dns-json", request.getHeader("Accept"))
                assertNull(request.getHeader("Cookie"))
                assertTrue(request.getHeader("User-Agent") != "user-agent-secret")
                assertNull(request.requestUrl?.queryParameter("private"))
            }
            assertFailsWith<UnknownHostException> { dns.lookup("other.example.org") }
            assertEquals(2, server.requestCount)
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun oneAddressFamilyCanSucceedWithoutSystemFallback() {
        val server = MockWebServer()
        server.enqueue(MockResponse().setBody("""{"Status":0,"Answer":[{"type":1,"data":"192.0.2.7"}]}"""))
        server.enqueue(MockResponse().setBody("""{"Status":0,"Answer":[]}"""))
        server.start()
        try {
            val result = CloudflareJsonDns(target, endpoint = server.url("/dns-query")).lookup(target)
            assertEquals("192.0.2.7", result.single().hostAddress)
            assertEquals(2, server.requestCount)
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun redirectsAreNotFollowedAndNoHostFallbackOccurs() {
        val server = MockWebServer()
        repeat(2) {
            server.enqueue(MockResponse().setResponseCode(302).setHeader("Location", "/fallback?leak=1"))
        }
        server.enqueue(MockResponse().setBody("""{"Status":0,"Answer":[{"type":1,"data":"192.0.2.9"}]}"""))
        server.start()
        try {
            assertFailsWith<Exception> {
                CloudflareJsonDns(target, endpoint = server.url("/dns-query")).lookup(target)
            }
            assertEquals(2, server.requestCount)
            assertEquals("/dns-query", server.takeRequest().requestUrl?.encodedPath)
            assertEquals("/dns-query", server.takeRequest().requestUrl?.encodedPath)
            assertNull(server.takeRequest(100, TimeUnit.MILLISECONDS))
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun malformedLargeNxDomainTruncatedAndPrivateAnswersFailClosed() {
        val failures = listOf(
            "not json", "x".repeat(65537), "{}",
            """{"Status":3,"Answer":[{"type":1,"data":"192.0.2.4"}]}""",
            """{"Status":0,"TC":true,"Answer":[{"type":1,"data":"192.0.2.4"}]}""",
            """{"Status":0,"Answer":[{"type":1,"data":"a.example.org"},{"type":28,"data":"::1"}]}""",
            """{"Status":0,"Answer":[{"type":1,"data":"127.0.0.1"},{"type":28,"data":"fc00::1"}]}""",
        )
        failures.forEach { body ->
            val server = MockWebServer()
            repeat(2) { server.enqueue(MockResponse().setBody(body)) }
            server.start()
            try {
                assertFailsWith<Exception> {
                    CloudflareJsonDns(target, endpoint = server.url("/dns-query")).lookup(target)
                }
                assertEquals(2, server.requestCount)
            } finally {
                server.shutdown()
            }
        }
    }

    @Test
    fun expiredDeadlineMakesNoQuery() {
        val server = MockWebServer()
        server.start()
        try {
            assertFailsWith<Exception> {
                CloudflareJsonDns(
                    target,
                    deadline = System.nanoTime() - 1,
                    endpoint = server.url("/dns-query"),
                ).lookup(target)
            }
            assertEquals(0, server.requestCount)
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun directAndProxyUseIsolatedRoutesAndKeepTls() {
        val direct = OkHttpClient.Builder().proxy(Proxy.NO_PROXY).build()
        val route = PluginDohRoute.select(direct, url, null)
        assertEquals("cloudflare", route.mode)
        assertTrue(route.client.dns is CloudflareJsonDns)
        assertSame(direct.hostnameVerifier, route.client.hostnameVerifier)
        assertSame(direct.sslSocketFactory, route.client.sslSocketFactory)
        assertNotSame(direct.connectionPool, route.client.connectionPool)
        assertFalse(route.client.followRedirects)
        assertFalse(route.client.followSslRedirects)
        assertTrue(direct.followRedirects)
        val proxy = Proxy(Proxy.Type.HTTP, InetSocketAddress.createUnresolved("proxy.example.org", 8080))
        val proxied = direct.newBuilder().proxy(proxy).build()
        val selected = PluginDohRoute.select(proxied, url, null)
        assertEquals("proxy", selected.mode)
        assertSame(proxy, selected.client.proxy)
        assertSame(proxied.dns, selected.client.dns)
        assertFalse(selected.client.followRedirects)
    }

    @Test
    fun runtimeNegotiatesBeforeModuleAndRejectsInvalidRequests() {
        val runtime = JsPluginRuntime.create("test-doh")
        val bridge = JsHttpBridge(runtime, { "doh-test" }, OkHttpClient(), dohAllowedHosts = listOf("*.example.org"))
        try {
            val source = """
                const enabled = ctx.http.supportsDoh === true
                export function check() { return enabled }
            """.trimIndent()
            runtime.start(mapOf("main.js" to source), "main.js") {
                CompositeHostDispatcher(listOf(bridge.functionNames() to bridge))
            }.getOrThrow()
            assertEquals("true", runtime.runOnRuntime { it.callFunction("main.js", "check") })
            for (args in listOf(
                """["https://example.org/",{"doh":"cloudflare"}]""",
                """["https://notexample.org/",{"doh":"cloudflare"}]""",
                """["http://a.example.org/",{"doh":"cloudflare"}]""",
                """["https://a.example.org/",{"doh":"unknown"}]""",
            )) assertTrue(bridge.invoke("ctx.http.get", args).startsWith("<error:"))
        } finally {
            bridge.cancelAll()
            runtime.close()
        }
    }
}
