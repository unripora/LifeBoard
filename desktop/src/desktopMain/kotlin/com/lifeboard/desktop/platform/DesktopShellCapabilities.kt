package com.lifeboard.desktop.platform

import com.lifeboard.shared.log.AppLogger
import com.lifeboard.shared.platform.FilePicker
import com.lifeboard.shared.platform.Notifier
import com.lifeboard.shared.platform.PickedFile
import com.lifeboard.shared.platform.TextFileExporter
import com.lifeboard.desktop.notify.DesktopNotifier
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.withContext
import kotlinx.coroutines.suspendCancellableCoroutine
import java.io.File
import javax.swing.JFileChooser
import javax.swing.SwingUtilities
import javax.swing.filechooser.FileNameExtensionFilter

/**
 * 桌面壳为业务核心提供的三项「必须由壳实现」的平台能力（Phase 1.1）。
 *
 * 迁移期有两套壳并存：
 * - 旧 JCEF/Compose 壳 → [AwtDesktopShell]（AWT 托盘气泡 + Swing 对话框）
 * - 新 Tauri 核心 → `ShellRpcCapabilities`（把调用转成对壳的 `host_request`）
 *
 * 业务装配 [com.lifeboard.desktop.DesktopPlatformDependencies] 只依赖本接口，
 * 不再直接 new AWT 实现。进程内只允许安装一次，安装后固定。
 */
interface DesktopShellCapabilities {
    val notifier: Notifier
    val filePicker: FilePicker
    val textExporter: TextFileExporter
}

/**
 * 旧壳的默认能力实现：行为与迁移前完全一致。
 *
 * 只在旧 JCEF / Compose 入口使用；新 Tauri 核心注入 RPC 版本。
 */
internal object AwtDesktopShell : DesktopShellCapabilities {
    override val notifier: Notifier by lazy { DesktopNotifier() }
    override val filePicker: FilePicker = SwingFilePicker()
    override val textExporter: TextFileExporter = SwingTextFileExporter
}

/**
 * [TextFileExporter] 的桌面实现：Swing 保存对话框，直接写到用户选的路径。
 *
 * 必须先在协程里挂起、再 `invokeLater` 把窗口排到事件循环顶层去弹：
 * 在协程栈内部开模态嵌套事件循环会让 Compose 的 flush 重入，
 * 表现为 `Symbol cannot be cast` 闪退（详见迁移前的排查记录）。
 */
internal object SwingTextFileExporter : TextFileExporter {

    override val available: Boolean = true

    override suspend fun export(fileName: String, mimeType: String, content: String): Boolean {
        val target = chooseTarget(fileName) ?: return false
        return withContext(Dispatchers.IO) {
            runCatching {
                target.parentFile?.mkdirs()
                target.writeText(content)
                true
            }.getOrDefault(false)
        }
    }

    private suspend fun chooseTarget(fileName: String): File? =
        suspendCancellableCoroutine { cont ->
            SwingUtilities.invokeLater {
                if (!cont.isActive) return@invokeLater
                val chosen = try {
                    JFileChooser().apply {
                        dialogTitle = "导出日志"
                        selectedFile = File(defaultDirectory(), fileName)
                        fileSelectionMode = JFileChooser.FILES_ONLY
                    }.let { chooser ->
                        if (chooser.showSaveDialog(null) == JFileChooser.APPROVE_OPTION) {
                            chooser.selectedFile
                        } else {
                            null
                        }
                    }
                } catch (e: Throwable) {
                    AppLogger.error("保存对话框异常", e)
                    null
                }
                cont.resumeWith(Result.success(chosen))
            }
        }

    private fun defaultDirectory(): File =
        File(System.getProperty("user.home")).takeIf { it.isDirectory } ?: File(".")
}

/**
 * [FilePicker] 的桌面实现，用 Swing 的 [JFileChooser]。
 *
 * 规则同 [SwingTextFileExporter]：任何情况下都不能就地弹模态窗口；
 * 同时只允许一个选择窗口，连点第二下直接当作取消。
 */
internal class SwingFilePicker : FilePicker {

    private val picking = Mutex()

    override suspend fun pickFile(mimeTypes: List<String>): PickedFile? {
        if (!picking.tryLock()) return null
        try {
            return suspendCancellableCoroutine { cont ->
                SwingUtilities.invokeLater {
                    if (!cont.isActive) return@invokeLater
                    val picked = try {
                        showChooser(mimeTypes)
                    } catch (e: Throwable) {
                        AppLogger.error("文件选择器异常", e)
                        null
                    }
                    cont.resumeWith(Result.success(picked))
                }
            }
        } finally {
            picking.unlock()
        }
    }

    private fun showChooser(mimeTypes: List<String>): PickedFile? {
        val chooser = JFileChooser().apply {
            dialogTitle = "选择插件文件"
            fileSelectionMode = JFileChooser.FILES_ONLY
            fileFilter = FileNameExtensionFilter("LifeBoard 插件包 (*.jsplugin)", "jsplugin")
            isAcceptAllFileFilterUsed = true
        }
        if (chooser.showOpenDialog(null) != JFileChooser.APPROVE_OPTION) return null
        val file: File = chooser.selectedFile ?: return null
        return PickedFile(
            uri = file.absolutePath,
            displayName = file.name,
            sizeBytes = file.length(),
        )
    }
}
