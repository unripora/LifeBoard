package com.lifeboard.shared.plugin.session

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

/**
 * 守住 [OriginSessionStore] 的 origin 归一化与按 origin 存取语义。
 *
 * 归一化是核心：`https://a` 与 `https://a:443` 必须落到同一个键，否则过盾一次
 * 只会对其中一种写法生效，换个 URL 写法又要重新过盾。
 */
class OriginSessionStoreTest {

    private val store = OriginSessionStore("test")

    @Test
    fun originOf_httpsDefaultPort_hasNoPort() {
        assertEquals("https://a.example", store.originOf("https://a.example/path?x=1"))
        // 显式写 443 也要归一化掉
        assertEquals("https://a.example", store.originOf("https://a.example:443/x"))
    }

    @Test
    fun originOf_httpDefaultPort_hasNoPort() {
        assertEquals("http://a.example", store.originOf("http://a.example/x"))
        assertEquals("http://a.example", store.originOf("http://a.example:80/x"))
    }

    @Test
    fun originOf_nonDefaultPort_isKept() {
        assertEquals("https://a.example:8443", store.originOf("https://a.example:8443/x"))
        assertEquals("http://a.example:8080", store.originOf("http://a.example:8080/x"))
    }

    @Test
    fun originOf_invalidUrl_returnsNull() {
        assertNull(store.originOf("file:///etc/passwd"))
        assertNull(store.originOf("not a url"))
    }

    @Test
    fun putGetRemove_roundTrip() {
        val origin = "https://a.example"
        store.put(origin, "cf_clearance=abc", "UA/1.0")

        val session = store.get(origin)
        assertEquals("cf_clearance=abc", session?.cookie)
        assertEquals("UA/1.0", session?.userAgent)

        store.remove(origin)
        assertNull(store.get(origin))
    }

    @Test
    fun separateStores_doNotShareData() {
        val origin = "https://a.example"
        val first = OriginSessionStore("plugin-a")
        val second = OriginSessionStore("plugin-b")

        first.put(origin, "cf_clearance=from-a", "UA/a")

        assertNull(second.get(origin), "不同实例的存储不能互相看到数据")
        assertEquals("cf_clearance=from-a", first.get(origin)?.cookie)
    }
}
