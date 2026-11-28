package com.lifeboard.shared.ui.plugin.detail

import androidx.compose.runtime.Composable

/**
 * 去掉 Dialog 自带的背景压暗（dim），让悬浮窗只靠阴影区分层级。
 *
 * 平台差异放在 expect/actual：安卓能拿到 DialogWindow 设置 dimAmount，
 * 桌面没有这个概念，实现为空。
 */
@Composable
internal expect fun ClearDialogDim()
