package com.lifeboard.shared.service

import com.lifeboard.plugin.api.AuthState
import com.lifeboard.plugin.api.LoginIntent
import com.lifeboard.plugin.api.LoginResult
import com.lifeboard.plugin.api.PluginHealth
import com.lifeboard.shared.platform.CollectOutcome
import com.lifeboard.shared.platform.PendingPlugin
import com.lifeboard.shared.platform.PluginInstallResult
import com.lifeboard.shared.platform.PluginSummary
import com.lifeboard.shared.plugin.PluginPageService
import kotlinx.coroutines.runBlocking
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * 插件列表页服务（M5c-1）的单测。
 *
 * 重点不在「调到没调到」，而在两条边界：
 * 1. 信任/启停使用的包名与指纹必须来自宿主快照，前端无参数可注入；
 * 2. 未信任的插件不去碰健康度/登录态（否则等于让未受信代码跑起来）。
 */
class PluginPageServiceTest {

    private fun summary(
        pluginId: String = "plugin_a",
        displayName: String = "插件甲",
        packageName: String = "com.demo.a",
        trusted: Boolean = true,
        needsLogin: Boolean = false,
        hashes: List<String> = listOf("aa11"),
    ) = PluginSummary(
        pluginId = pluginId,
        displayName = displayName,
        packageName = packageName,
        versionName = "1.0.0",
        archiveName = "a.jsplugin",
        metricCount = 3,
        trusted = trusted,
        signatureHashes = hashes,
        needsLogin = needsLogin,
    )

    @Test
    fun `引擎不可用时只给说明`() = runBlocking {
        val service = PluginPageService(FakePluginHost(engine = false), null, null)

        val page = service.page()

        assertTrue(page.engineUnavailable)
        assertTrue(page.installed.isEmpty())
    }

    @Test
    fun `页行带出健康度与登录态`() = runBlocking {
        val host = FakePluginHost(listOf(summary(needsLogin = true)))
        val invoker = FakePluginInvoker(
            healthState = PluginHealth.Healthy,
            auth = AuthState.LoggedIn("138****1234"),
        )
        val page = PluginPageService(host, invoker, FakeFilePicker()).page()

        val row = page.installed.single()
        assertEquals(true, row.healthy)
        assertEquals("已登录：138****1234", row.loginText)
        assertTrue(row.trusted)
        assertFalse(row.authStateUnknown)
    }

    @Test
    fun `未信任时不读健康度与登录态`() = runBlocking {
        val host = FakePluginHost(listOf(summary(trusted = false, needsLogin = true)))
        val invoker = FakePluginInvoker(healthState = PluginHealth.Broken("账号失效"))
        val row = PluginPageService(host, invoker, FakeFilePicker()).page().installed.single()

        assertNull(row.healthy)
        assertEquals("", row.healthMessage)
        assertEquals("", row.loginText)
        assertFalse(row.authStateUnknown)
    }

    @Test
    fun `健康度异常带出原因`() = runBlocking {
        val host = FakePluginHost(listOf(summary()))
        val invoker = FakePluginInvoker(healthState = PluginHealth.Degraded("登录即将过期"))
        val row = PluginPageService(host, invoker, FakeFilePicker()).page().installed.single()

        assertEquals(false, row.healthy)
        assertEquals("登录即将过期", row.healthMessage)
    }

    @Test
    fun `开启插件时用宿主快照的指纹信任`() = runBlocking {
        val host = FakePluginHost(listOf(summary(hashes = listOf("aa", "bb"))))
        val service = PluginPageService(host, null, FakeFilePicker())
        service.page()

        assertTrue(service.setEnabled("plugin_a", true))
        assertEquals("com.demo.a" to setOf("aa", "bb"), host.trusted.single())
    }

    @Test
    fun `关闭插件时撤销信任`() = runBlocking {
        val host = FakePluginHost(listOf(summary()))
        val service = PluginPageService(host, null, FakeFilePicker())
        service.page()

        assertTrue(service.setEnabled("plugin_a", false))
        assertEquals(listOf("plugin_a"), host.revoked)
        assertTrue(host.trusted.isEmpty())
    }

    @Test
    fun `快照里没有的插件不能开启`() = runBlocking {
        val host = FakePluginHost(emptyList())
        val service = PluginPageService(host, null, FakeFilePicker())
        service.page()

        assertFalse(service.setEnabled("ghost", true))
        assertTrue(host.trusted.isEmpty())
    }

    @Test
    fun `信任待处理包时用快照里的包名与指纹`() = runBlocking {
        val pending = PendingPlugin(
            archiveName = "b.jsplugin",
            packageName = "com.demo.b",
            versionName = "2.0.0",
            unsigned = false,
            reason = "未信任",
            signatureHashes = listOf("cc22"),
        )
        val host = FakePluginHost(pendingRows = listOf(pending))
        val service = PluginPageService(host, null, FakeFilePicker())
        service.page()

        assertTrue(service.trust("b.jsplugin"))
        assertEquals("com.demo.b" to setOf("cc22"), host.trusted.single())
    }

    @Test
    fun `没有签名的包不可信任`() = runBlocking {
        val pending = PendingPlugin("c.jsplugin", "com.demo.c", "1.0", true, "无签名", emptyList())
        val host = FakePluginHost(pendingRows = listOf(pending))
        val service = PluginPageService(host, null, FakeFilePicker())
        service.page()

        assertFalse(service.trust("c.jsplugin"))
        assertTrue(host.trusted.isEmpty())
    }

    @Test
    fun `删除待处理包走 uninstallPending`() = runBlocking {
        val host = FakePluginHost()
        val service = PluginPageService(host, null, FakeFilePicker())

        assertTrue(service.deletePending("bad.jsplugin"))
        assertEquals(listOf("bad.jsplugin"), host.deletedPending)
    }

    @Test
    fun `卸载透传 clearData`() = runBlocking {
        val host = FakePluginHost()
        val service = PluginPageService(host, null, FakeFilePicker())

        assertTrue(service.uninstall("plugin_a", clearData = true))
        assertEquals(listOf("plugin_a" to true), host.uninstalled)
    }

    @Test
    fun `清除数据走 clearPluginData`() = runBlocking {
        val host = FakePluginHost()
        val service = PluginPageService(host, null, FakeFilePicker())

        assertTrue(service.clearData("plugin_a"))
        assertEquals(listOf("plugin_a"), host.clearedData)
    }

    @Test
    fun `没有文件选择器时安装失败`() = runBlocking {
        val service = PluginPageService(FakePluginHost(), null, filePicker = null)

        val result = service.install()

        assertEquals(PluginPageService.FAILED, result.kind)
        assertTrue(result.message.orEmpty().isNotBlank())
    }

    @Test
    fun `用户取消选择返回 CANCELLED`() = runBlocking {
        val service = PluginPageService(FakePluginHost(), null, FakeFilePicker(file = null))

        assertEquals(PluginPageService.CANCELLED, service.install().kind)
    }

    @Test
    fun `覆盖安装确认使用冲突包名`() = runBlocking {
        val host = FakePluginHost()
        host.installOutcome = PluginInstallResult.Conflict("com.demo.a", "2.0", "1.0")
        val service = PluginPageService(host, null, FakeFilePicker())
        assertEquals(PluginPageService.CONFLICT, service.install().kind)

        assertTrue(service.resolveOverwrite(confirm = true))
        assertEquals("com.demo.a", host.overwritePackage)
    }

    @Test
    fun `放弃覆盖安装清掉暂存`() = runBlocking {
        val host = FakePluginHost()
        host.installOutcome = PluginInstallResult.Conflict("com.demo.a", "2.0", "1.0")
        val service = PluginPageService(host, null, FakeFilePicker())
        service.install()

        assertTrue(service.resolveOverwrite(confirm = false))
        assertEquals(1, host.discardCalls)
        assertNull(host.overwritePackage)
    }

    @Test
    fun `登录需要验证码时返回字段并允许重来`() = runBlocking {
        val invoker = FakePluginInvoker(
            loginResult = LoginResult.NeedInput(
                prompt = "输入验证码",
                fields = listOf(
                    com.lifeboard.plugin.api.InputField("otp", "验证码", false, "6 位数字"),
                ),
                captchaImage = "data:image/png;base64,xx",
            ),
        )
        val service = PluginPageService(FakePluginHost(), invoker, FakeFilePicker())

        val ui = service.auth("plugin_a", "OPEN", emptyMap())

        assertEquals(PluginPageService.NEED_INPUT, ui.state)
        assertEquals(1, ui.fields.size)
        assertEquals("6 位数字", ui.fields.single().hint)
        assertTrue(ui.canRestart)
        assertEquals("data:image/png;base64,xx", ui.captchaImage)
    }

    @Test
    fun `登录成功返回 SUCCESS`() = runBlocking {
        val invoker = FakePluginInvoker(loginResult = LoginResult.Success)
        val service = PluginPageService(FakePluginHost(), invoker, FakeFilePicker())

        val ui = service.auth("plugin_a", "SUBMIT", mapOf("account" to "u"))

        assertEquals(PluginPageService.SUCCESS, ui.state)
        assertEquals(LoginIntent.SUBMIT, invoker.logins.single().second?.intent)
    }

    @Test
    fun `登录失败带出错误`() = runBlocking {
        val invoker = FakePluginInvoker(loginResult = LoginResult.Failure("账号或密码错误"))
        val service = PluginPageService(FakePluginHost(), invoker, FakeFilePicker())

        val ui = service.auth("plugin_a", "SUBMIT", mapOf("account" to "u"))

        assertEquals(PluginPageService.FAILED, ui.state)
        assertEquals("账号或密码错误", ui.error)
    }

    @Test
    fun `登出走 invoker 并关闭表单`() = runBlocking {
        val invoker = FakePluginInvoker()
        val service = PluginPageService(FakePluginHost(), invoker, FakeFilePicker())

        val ui = service.auth("plugin_a", PluginPageService.INTENT_LOGOUT, emptyMap())

        assertEquals(PluginPageService.CLOSED, ui.state)
        assertEquals(listOf("plugin_a"), invoker.logouts)
    }

    @Test
    fun `同步结果按采集口径翻译`() = runBlocking {
        val ok = PluginPageService(
            FakePluginHost(),
            FakePluginInvoker(collectOutcome = CollectOutcome.Success(written = 3)),
            FakeFilePicker(),
        ).sync("plugin_a")
        assertTrue(ok.ok)
        assertTrue(ok.message.orEmpty().contains("3"))

        val failed = PluginPageService(
            FakePluginHost(),
            FakePluginInvoker(collectOutcome = CollectOutcome.Failed("网络不可用")),
            FakeFilePicker(),
        ).sync("plugin_a")
        assertFalse(failed.ok)
        assertEquals("网络不可用", failed.message)
    }

    @Test
    fun `详情返回信息与插件节点树`() = runBlocking {
        val host = FakePluginHost(listOf(summary()))
        val invoker = FakePluginInvoker(detailRoot = com.lifeboard.plugin.api.TextNode(title = "状态"))
        val service = PluginPageService(host, invoker, FakeFilePicker())
        service.page()

        val detail = service.detail("plugin_a")

        assertEquals("插件甲", detail.info?.displayName)
        assertTrue(detail.root is com.lifeboard.plugin.api.TextNode)
    }

    @Test
    fun `未信任的插件不出节点树`() = runBlocking {
        val host = FakePluginHost(listOf(summary(trusted = false)))
        val invoker = FakePluginInvoker(detailRoot = com.lifeboard.plugin.api.TextNode(title = "状态"))
        val service = PluginPageService(host, invoker, FakeFilePicker())
        service.page()

        val detail = service.detail("plugin_a")

        assertNull(detail.root)
        assertEquals("插件甲", detail.info?.displayName)
    }

    @Test
    fun `插件不存在时详情 info 为 null`() = runBlocking {
        val service = PluginPageService(FakePluginHost(), null, FakeFilePicker())

        val detail = service.detail("ghost")

        assertNull(detail.info)
        assertNull(detail.root)
    }

    @Test
    fun `全部数据按指标分组并带可用范围`() = runBlocking {
        val page = com.lifeboard.shared.platform.PluginRawPage(
            groups = listOf(
                com.lifeboard.shared.platform.PluginRawGroup(
                    metricKey = "steps",
                    displayName = "步数",
                    unit = "步",
                    records = listOf(com.lifeboard.plugin.api.RawRecord(1_000L, 123.0, "手动补录")),
                ),
            ),
            available = "2026-11-01" to "2026-11-28",
        )
        val service = PluginPageService(
            FakePluginHost(),
            null,
            FakeFilePicker(),
            FakePluginDetailStore(page),
        )

        val raw = service.raw("plugin_a", from = null, to = "2026-11-28")

        val group = raw.groups.single()
        assertEquals("步数", group.displayName)
        assertEquals(123.0, group.records.single().value)
        assertEquals("手动补录", group.records.single().detail)
        assertEquals("2026-11-01", raw.availableFrom)
        assertEquals("2026-11-28", raw.availableTo)
    }

    @Test
    fun `没有详情存储时全部数据为空`() = runBlocking {
        val service = PluginPageService(FakePluginHost(), null, FakeFilePicker())

        val raw = service.raw("plugin_a", from = null, to = "2026-11-28")

        assertTrue(raw.groups.isEmpty())
        assertNull(raw.availableFrom)
    }
}
