package com.lifeboard.app.web

import kotlinx.coroutines.Job
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SurfaceNavigationTest {
    private val first = SurfaceTarget("forum", "a", "https://example.test/t/1")

    @Test fun `重复点击同一入口不打断正在加载的页面`() {
        val navigation = SurfaceNavigation()
        val current = Job()
        navigation.navigate(first) { current }
        navigation.navigate(first.copy()) { error("同一入口不应重载") }
        assertFalse(current.isCancelled)
        current.complete()
    }

    @Test fun `同域不同路径查询锚点以及插件实例变化都重新导航`() {
        for (next in listOf(
            first.copy(url = "https://example.test/t/2"),
            first.copy(url = "${first.url}?page=2"),
            first.copy(url = "${first.url}#floor"),
            first.copy(pluginId = "other"),
            first.copy(instanceId = "b"),
        )) {
            val navigation = SurfaceNavigation()
            val pending = Job()
            var launches = 0
            navigation.navigate(first) { launches++; pending }
            navigation.navigate(next) {
                assertTrue("新页面开始前应取消旧导航", pending.isCancelled)
                launches++
                null
            }
            assertEquals(2, launches)
        }
    }
}
