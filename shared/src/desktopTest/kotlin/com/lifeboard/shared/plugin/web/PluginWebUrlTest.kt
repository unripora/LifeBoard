package com.lifeboard.shared.plugin.web

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Surface 地址校验：与 Rust `services::plugin_page` 同一套规则。
 *
 * 不测网络，只守住「哪些地址允许进入不挂 sandbox 的 iframe」。
 */
class PluginWebUrlTest {

    @Test
    fun `只接受本机与私网 http 地址`() {
        assertEquals("http://127.0.0.1:3000/", PluginWebUrl.validate("http://127.0.0.1:3000/"))
        assertEquals("http://192.168.1.8:8080/", PluginWebUrl.validate("http://192.168.1.8:8080/"))
        assertEquals("http://localhost:3000/", PluginWebUrl.validate("http://localhost:3000"))
        assertNotNull(PluginWebUrl.validate("http://[::1]:3000/"))

        assertNull(PluginWebUrl.validate("https://example.com/"))
        assertNull(PluginWebUrl.validate("file:///etc/passwd"))
        assertNull(PluginWebUrl.validate("http://user:pass@127.0.0.1:3000/"))
        assertNull(PluginWebUrl.validate(""))
    }

    @Test
    fun `拒绝宿主自身 origin`() {
        assertNull(PluginWebUrl.validate("https://appassets.lifeboard.local/index.html"))
        assertNull(PluginWebUrl.validate("http://tauri.localhost/"))
    }

    @Test
    fun `私网判定不含链路本地与公网`() {
        assertTrue(PluginWebUrl.isPrivateHost("localhost"))
        assertTrue(PluginWebUrl.isPrivateHost("127.0.0.1"))
        assertTrue(PluginWebUrl.isPrivateHost("10.1.2.3"))
        assertTrue(PluginWebUrl.isPrivateHost("172.16.0.1"))
        assertTrue(PluginWebUrl.isPrivateHost("172.31.255.254"))
        assertTrue(PluginWebUrl.isPrivateHost("192.168.0.2"))
        assertTrue(PluginWebUrl.isPrivateHost("::1"))

        assertFalse(PluginWebUrl.isPrivateHost("172.32.0.1"))
        assertFalse(PluginWebUrl.isPrivateHost("169.254.169.254"))
        assertFalse(PluginWebUrl.isPrivateHost("8.8.8.8"))
        assertFalse(PluginWebUrl.isPrivateHost("example.com"))
    }
}
