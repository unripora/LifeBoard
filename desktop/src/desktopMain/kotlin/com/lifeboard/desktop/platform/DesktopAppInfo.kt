package com.lifeboard.desktop.platform

import com.lifeboard.shared.log.AppLogger
import com.lifeboard.shared.platform.AppIconProvider
import com.lifeboard.shared.platform.AppInfo
import java.time.LocalDateTime
import java.time.format.DateTimeFormatter

/** [AppInfo] 的桌面实现，读 JVM 系统属性 */
internal class DesktopAppInfo : AppInfo {

    override val packageId: String = "com.lifeboard.desktop"

    override val versionName: String
        get() = DesktopAppInfo::class.java.`package`?.implementationVersion ?: "dev"

    override val osDescription: String
        get() = "${System.getProperty("os.name")} ${System.getProperty("os.version")}"

    override val deviceDescription: String
        get() = "${System.getProperty("os.arch")} · ${System.getProperty("java.version")}"

    override fun nowForExport(): String =
        LocalDateTime.now().format(DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss"))

    override val appLabel: String = "LifeBoard"

    // 桌面版没有「构建号」这个概念，给 0 让界面省略括号部分，而不是编一个假数字
    override val buildNumber: Long = 0L

    override val minPlatform: String = "Windows 10"

    override val targetPlatform: String = "Windows 11"

    override val updatedAt: String = "未知"
}

/**
 * 桌面端的应用自身图标。
 *
 * 图标取自 `desktop/src/desktopMain/resources/icon.png`，由 Gradle 打进 jar 根路径。
 * 读不到时返回 null 而不是造一张假图标：调用方会退化成首字母占位，
 * 用一个凭空画出来的方块掩盖打包问题只会让人更难发现。
 */
internal object DesktopAppIconProvider : AppIconProvider {
    override suspend fun appIconPng(): ByteArray? = runCatching {
        DesktopAppIconProvider::class.java.getResourceAsStream("/icon.png")?.use { it.readBytes() }
    }.onFailure {
        AppLogger.warn("读取桌面端图标失败：${it.message ?: it::class.simpleName}")
    }.getOrNull()
}
