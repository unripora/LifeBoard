package com.lifeboard.shared.ui.plugin.detail

import android.view.Window
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.platform.LocalView

/**
 * 安卓：Compose Dialog 的窗口挂在 `ComposeView.parent`（DialogWindowProvider）上，
 * 拿到 Window 后把 dimAmount 置 0，遮罩就从视觉上去掉了。
 */
@Composable
internal actual fun ClearDialogDim() {
    val view = LocalView.current
    LaunchedEffect(view) {
        runCatching {
            val provider = view.parent ?: return@runCatching
            val window = provider.javaClass.methods
                .firstOrNull { it.name == "getWindow" }
                ?.invoke(provider) as? Window
                ?: return@runCatching
            window.setDimAmount(0f)
        }
    }
}
