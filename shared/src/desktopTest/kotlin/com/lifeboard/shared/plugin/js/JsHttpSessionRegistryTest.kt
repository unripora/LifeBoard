package com.lifeboard.shared.plugin.js

import okhttp3.HttpUrl.Companion.toHttpUrl
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue

/**
 * HTTP 会话按账号实例隔离的回归。
 *
 * 多账号功能允许同一插件的两个账号各自登录，但它们共用一份运行时。
 * 会话名由插件决定（例如固定叫 `gateway`），若只按名称索引，第二个账号会
 * 复用第一个账号的 CookieJar 与请求头——表现为串号请求或把对方顶下线。
 */
class JsHttpSessionRegistryTest {

    private val registry = JsHttpSessionRegistry()

    @Test
    fun `同名会话在两个账号下不共享 Cookie`() {
        val a = registry.create("inst_a", "gateway", adoptAsDefault = true)
        val b = registry.create("inst_b", "gateway", adoptAsDefault = true)

        assertNotEquals(a.key, b.key, "实例作用域必须进入内部键")
        assertEquals("gateway", a.name)
        assertEquals("gateway", b.name, "返回给 JS 的会话名不能被加上实例前缀")

        a.session.jar.put("session", "a-token", "example.test")
        b.session.jar.put("session", "b-token", "example.test")

        val url = "https://example.test/".toHttpUrl()
        assertEquals(listOf("a-token"), a.session.jar.load(url).map { it.value })
        assertEquals(listOf("b-token"), b.session.jar.load(url).map { it.value })
    }

    @Test
    fun `默认会话也按账号分区`() {
        registry.create("inst_a", "gateway", adoptAsDefault = true)

        // B 没有建过会话：不能继承 A 的默认会话，应落到内置默认
        val b = registry.resolve("inst_b", null)
        assertEquals(JsHttpSession.BUILT_IN_DEFAULT, b.name)
        assertEquals(JsHttpSession.BUILT_IN_DEFAULT, registry.defaultName("inst_b"))

        // A 的不带会话名请求落到自己的 gateway
        assertEquals("gateway", registry.resolve("inst_a", null).name)
        assertEquals("gateway", registry.defaultName("inst_a"))
    }

    @Test
    fun `同一账号重复取名复用同一个会话`() {
        val first = registry.create("inst_a", "gateway", adoptAsDefault = false)
        val second = registry.create("inst_a", "gateway", adoptAsDefault = false)
        assertEquals(first.key, second.key)
        assertTrue(first.session === second.session)
    }

    @Test
    fun `临时会话不抢占默认会话`() {
        registry.create("inst_a", "gateway", adoptAsDefault = true)
        registry.create("inst_a", "temp", adoptAsDefault = false)

        assertEquals("gateway", registry.defaultName("inst_a"))
        val viaDefault = registry.resolve("inst_a", null)
        assertEquals("gateway", viaDefault.name)
        // 显式指定仍可拿到临时会话，且与默认会话是不同的 CookieJar
        val explicit = registry.resolve("inst_a", "temp")
        assertNotEquals(viaDefault.key, explicit.key)
    }

    @Test
    fun `请求头与重定向配置不跨账号`() {
        val a = registry.create("inst_a", "gw", adoptAsDefault = false)
        val b = registry.create("inst_b", "gw", adoptAsDefault = false)

        a.session.setDefaultHeader("Origin", "https://a.example")
        a.session.followRedirects = false

        assertTrue(b.session.defaultHeadersSnapshot().isEmpty())
        assertTrue(b.session.followRedirects, "B 的重定向策略不能被 A 修改")
    }

    @Test
    fun `实例空串沿用默认账号兼容旧会话`() {
        val legacy = registry.create("", "gateway", adoptAsDefault = true)
        val resolved = registry.resolve("", null)
        assertEquals(legacy.key, resolved.key)
        assertEquals("gateway", resolved.name)
    }

    @Test
    fun `实例名与会话名中的分隔符不会造成键碰撞`() {
        val first = registry.resolve("a|1", "b")
        val second = registry.resolve("a", "1|b")
        assertNotEquals(first.key, second.key)
    }
}
