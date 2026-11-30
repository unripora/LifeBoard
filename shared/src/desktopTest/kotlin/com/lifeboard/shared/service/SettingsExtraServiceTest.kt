package com.lifeboard.shared.service

import com.lifeboard.shared.platform.RefreshInterval
import com.lifeboard.shared.settings.SettingsExtraService
import kotlinx.coroutines.runBlocking
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * 设置页采集/关于两块（M5d）的服务层单测。
 *
 * 断言三件事：选项标签由 Kotlin 侧给出、未知枚举名被拒绝、未装配能力时降级而不是抛异常。
 */
class SettingsExtraServiceTest {

    @Test
    fun `采集设置带出当前周期与全部选项`() {
        val service = SettingsExtraService(FakeCollection(RefreshInterval.HOUR_6))
        val dto = service.collectionSettings()

        assertEquals("HOUR_6", dto.interval)
        assertTrue(dto.supportsAutoRefresh)
        assertEquals(RefreshInterval.entries.size, dto.options.size)
        assertEquals("每 6 小时", dto.options.first { it.name == "HOUR_6" }.label)
    }

    @Test
    fun `平台不支持自动刷新时不给选项`() = runBlocking {
        val backend = FakeCollection(RefreshInterval.OFF, supportsAutoRefresh = false)
        val service = SettingsExtraService(backend)

        assertFalse(service.collectionSettings().supportsAutoRefresh)
        assertTrue(service.collectionSettings().options.isEmpty())
        assertFalse(service.setCollectionInterval("DAILY"))
        assertTrue(backend.writes.isEmpty())
    }

    @Test
    fun `未知周期名被拒绝且不写库`() = runBlocking {
        val backend = FakeCollection()
        val service = SettingsExtraService(backend)

        assertFalse(service.setCollectionInterval("EVERY_MINUTE"))
        assertTrue(backend.writes.isEmpty())
    }

    @Test
    fun `写入合法周期只触发一次重排`() = runBlocking {
        val backend = FakeCollection()
        val service = SettingsExtraService(backend)

        assertTrue(service.setCollectionInterval("MIN_30"))
        assertEquals(listOf(RefreshInterval.MIN_30), backend.writes)
        assertEquals(RefreshInterval.MIN_30, backend.currentInterval())
    }

    @Test
    fun `没有读屏能力时开关不存在且写入被拒`() = runBlocking {
        val backend = FakeCapture(available = false)
        val service = SettingsExtraService(capture = backend)

        val dto = service.captureSettings()
        assertFalse(dto.available)
        assertFalse(service.setPauseOnScreenOff(false))
        assertTrue(backend.writes.isEmpty())
    }

    @Test
    fun `读屏开关读写`() = runBlocking {
        val backend = FakeCapture(pause = true)
        val service = SettingsExtraService(capture = backend)

        assertTrue(service.captureSettings().pauseOnScreenOff)
        assertTrue(service.setPauseOnScreenOff(false))
        assertEquals(listOf(false), backend.writes)
        assertFalse(backend.isPauseOnScreenOff())
    }

    @Test
    fun `未装配图标时返回 null`() = runBlocking {
        assertNull(SettingsExtraService().appIconDataUri())
    }

    @Test
    fun `图标编码为 png data uri`() = runBlocking {
        val service = SettingsExtraService(appIcon = FakeAppIcon(byteArrayOf(1, 2, 3)))

        assertEquals("data:image/png;base64,AQID", service.appIconDataUri())
    }

    @Test
    fun `空图标字节按不可用处理`() = runBlocking {
        val service = SettingsExtraService(appIcon = FakeAppIcon(ByteArray(0)))

        assertNull(service.appIconDataUri())
    }
}
