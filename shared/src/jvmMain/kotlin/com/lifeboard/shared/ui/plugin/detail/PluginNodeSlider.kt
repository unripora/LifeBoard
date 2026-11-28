package com.lifeboard.shared.ui.plugin.detail

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Slider
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import com.lifeboard.plugin.api.SliderNode
import com.lifeboard.shared.ui.theme.GlassCard
import kotlin.math.abs
import kotlin.math.roundToInt

/**
 * 数值滑块。
 *
 * ## 提交时机
 *
 * 拖动过程只改本地状态，松手（`onValueChangeFinished`）才回传一次。
 * 拖动中每帧提交会让插件被高频调用，也会让「本地值 / 插件回传值」来回抖动。
 *
 * ## 本地状态什么时候重置
 *
 * key 里带上 `node.value`：插件在下一次 `detailUi` 里给出新值（提交成功后的
 * 确认值）时，滑块回到插件给的受控值；插件不刷新则保留用户拖到的位置。
 */
@Composable
internal fun RenderSlider(node: SliderNode, context: RenderContext) {
    val min = node.min
    val max = if (node.max > min) node.max else min + 1.0
    val controlled = node.value.coerceIn(min, max).toFloat()
    var local by remember(node.id, node.actionId, node.value) { mutableStateOf(controlled) }

    val enabled = node.enabled && !context.busy && !node.actionId.isNullOrBlank()
    val unit = node.unit
    val steps = sliderSteps(node.step, min, max)

    GlassCard(modifier = Modifier.fillMaxWidth()) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                node.label,
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Text(
                formatSliderValue(local.toDouble()) + unit,
                style = MaterialTheme.typography.titleSmall,
                fontWeight = FontWeight.SemiBold,
                color = MaterialTheme.colorScheme.primary,
            )
        }
        Slider(
            value = local,
            onValueChange = { local = it },
            onValueChangeFinished = {
                node.actionId?.let { context.onAction(it, formatSliderValue(local.toDouble())) }
            },
            valueRange = min.toFloat()..max.toFloat(),
            steps = steps,
            enabled = enabled,
        )
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(
                formatSliderValue(min) + unit,
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Text(
                formatSliderValue(max) + unit,
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
    }
}

/**
 * 步长换算成 Compose Slider 的 `steps`（中间刻度数）。
 *
 * `step <= 0` 表示连续滑动，返回 0。上限 100：再多刻度在手机上已经点不准，
 * 无障碍焦点也会被几百个刻度撑爆。
 */
private fun sliderSteps(step: Double, min: Double, max: Double): Int {
    if (step <= 0.0) return 0
    val segments = ((max - min) / step).roundToInt() - 1
    return segments.coerceIn(0, 100)
}

/**
 * 数值文本：整数不带小数点，小数最多两位且去掉尾随零。
 *
 * 回传给插件用的是同一份文本，避免出现 `50.0` 这种插件还要额外处理的形式。
 */
internal fun formatSliderValue(value: Double): String {
    if (abs(value - value.roundToInt()) < 1e-9) return value.roundToInt().toString()
    val rounded = (value * 100).roundToInt() / 100.0
    return rounded.toString().trimEnd('0').trimEnd('.')
}
