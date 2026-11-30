package com.lifeboard.shared.settings

import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import com.lifeboard.shared.ui.theme.ColorPalette
import com.lifeboard.shared.ui.theme.ThemeMode

/**
 * [AppearanceState] 的 Compose 观察适配（M-pre）。
 *
 * 状态本身已改成 [kotlinx.coroutines.flow.StateFlow]，Compose 组件不能直接读属性；
 * 这两个扩展把「订阅 + 取值」收在一处，调用点只需 `appearance.modeState()`。
 * 将来删 Compose 壳时，连同本文件一起删即可。
 */
@Composable
fun AppearanceState.modeState(): ThemeMode = mode.collectAsState().value

@Composable
fun AppearanceState.paletteState(): ColorPalette = palette.collectAsState().value
