package com.lifeboard.shared.ui.plugin.detail

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.lifeboard.plugin.api.BarChartSpec
import com.lifeboard.plugin.api.ChartPoint
import com.lifeboard.plugin.api.ChartSpec
import com.lifeboard.plugin.api.LineChartSpec
import com.lifeboard.plugin.api.ProgressRingSpec
import com.lifeboard.plugin.api.StageChartSpec
import kotlin.math.max

/**
 * 图表渲染（宿主内置模板）。
 *
 * 全部手写，不引第三方图表库：项目已有的柱状图也是手写比例，
 * 引一个库只为三张小图不划算，而且库的默认配色很难跟随玻璃主题。
 *
 * **数据量在这里收口**。插件传什么都得先经过 [limitPoints]：
 * 详情页是同步渲染，几千个点会直接把主线程拖住。
 * 这是宿主的责任，不能指望插件自觉。
 */
@Composable
fun ChartRenderer(spec: ChartSpec, modifier: Modifier = Modifier) {
    when (spec) {
        is LineChartSpec -> LineChart(spec, modifier)
        is BarChartSpec -> BarChart(spec, modifier)
        is ProgressRingSpec -> ProgressRing(spec, modifier)
        is StageChartSpec -> StageChart(spec, modifier)
    }
}

/** 构成条：一条水平堆叠条 + 每段图例；0 分钟的段跳过，与 Web 端口径一致 */
@Composable
private fun StageChart(spec: StageChartSpec, modifier: Modifier = Modifier) {
    val stages = spec.stages.filter { it.minutes > 0 }
    if (stages.isEmpty()) {
        EmptyChart(modifier)
        return
    }
    val total = stages.sumOf { it.minutes }
    val palette = listOf(Color(0xFF4F5BD5), Color(0xFF4F8CFF), Color(0xFFA37ACC), Color(0xFFF2A350))

    Column(modifier = modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Row(modifier = Modifier.fillMaxWidth().height(14.dp).clip(RoundedCornerShape(7.dp))) {
            stages.forEachIndexed { index, stage ->
                Box(
                    modifier = Modifier
                        .weight(stage.minutes.toFloat())
                        .fillMaxHeight()
                        .background(palette[index % palette.size]),
                )
            }
        }
        stages.forEachIndexed { index, stage ->
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Box(
                    modifier = Modifier
                        .size(8.dp)
                        .clip(RoundedCornerShape(4.dp))
                        .background(palette[index % palette.size]),
                )
                Text(
                    "${stage.label} ${formatMinutes(stage.minutes)}（${Math.round(stage.minutes / total * 100)}%）",
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
        Text(
            spec.totalText ?: "总计 ${formatMinutes(total)}",
            style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

/** 分钟数格式化为「x 小时 y 分」，与 Web 端 `formatMinutes` 一致 */
private fun formatMinutes(minutes: Double): String {
    if (minutes <= 0 || minutes.isNaN() || minutes.isInfinite()) return "0 分钟"
    val total = Math.round(minutes)
    val hours = total / 60
    val mins = total % 60
    return if (hours > 0) "$hours 小时 $mins 分" else "$mins 分钟"
}

/**
 * 限制数据点数量。
 *
 * 超出上限时**等距抽样**而不是取前 N 个：取前 N 个会让折线只显示开头一段，
 * 后面的趋势直接消失，比不显示更误导。
 */
private fun limitPoints(points: List<ChartPoint>, max: Int): List<ChartPoint> {
    if (points.size <= max) return points
    val step = points.size.toFloat() / max
    return (0 until max).map { points[(it * step).toInt().coerceAtMost(points.lastIndex)] }
}

/** 折线图：点连线 + 首尾标签；`series` 非空时走多序列渲染 */
@Composable
private fun LineChart(spec: LineChartSpec, modifier: Modifier = Modifier) {
    if (spec.series.isNotEmpty()) {
        MultiSeriesLineChart(spec, modifier)
        return
    }
    val points = limitPoints(spec.points, MAX_POINTS)
    if (points.isEmpty()) {
        EmptyChart(modifier)
        return
    }

    val lineColor = MaterialTheme.colorScheme.primary
    val fillColor = lineColor.copy(alpha = 0.12f)
    val maxValue = max(points.maxOf { it.value }, 1.0)

    Column(modifier = modifier.fillMaxWidth()) {
        // 峰值与单位单独提出来：折线本身看不出绝对量级
        Text(
            "峰值 ${formatValue(points.maxOf { it.value })}${spec.unit}",
            style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )

        androidx.compose.foundation.Canvas(
            modifier = Modifier
                .fillMaxWidth()
                .height(120.dp)
                .padding(top = 8.dp),
        ) {
            val w = size.width
            val h = size.height
            val stepX = if (points.size > 1) w / (points.size - 1) else w

            // y 轴留 10% 顶部余量，峰值不会贴着上边框
            val scaleY = h * 0.9f / maxValue.toFloat()

            val linePath = Path()
            val fillPath = Path()
            points.forEachIndexed { i, p ->
                val x = i * stepX
                val y = h - (p.value.toFloat() * scaleY)
                if (i == 0) {
                    linePath.moveTo(x, y)
                    fillPath.moveTo(x, h)
                    fillPath.lineTo(x, y)
                } else {
                    linePath.lineTo(x, y)
                    fillPath.lineTo(x, y)
                }
            }
            fillPath.lineTo((points.size - 1) * stepX, h)
            fillPath.close()

            drawPath(fillPath, color = fillColor)
            drawPath(
                linePath,
                color = lineColor,
                style = Stroke(width = 2.dp.toPx(), cap = StrokeCap.Round),
            )
        }

        Row(
            modifier = Modifier.fillMaxWidth().padding(top = 4.dp),
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            AxisLabel(points.first().label)
            AxisLabel(points.last().label)
        }
    }
}

/**
 * 多序列折线图：多条线共用一套 y 轴比例，下方给图例。
 *
 * 共用比例而不是各自归一化：叠加对比的意义就是看量级差异，
 * 各自缩放到满屏会让「步数」和「睡眠」看起来一样高，反而误导。
 */
@Composable
private fun MultiSeriesLineChart(spec: LineChartSpec, modifier: Modifier = Modifier) {
    val series = spec.series
        .map { it.name to limitPoints(it.points, MAX_POINTS) }
        .filter { it.second.isNotEmpty() }
    if (series.isEmpty()) {
        EmptyChart(modifier)
        return
    }

    val palette = listOf(
        MaterialTheme.colorScheme.primary,
        MaterialTheme.colorScheme.tertiary,
        MaterialTheme.colorScheme.secondary,
        MaterialTheme.colorScheme.error,
    )
    val maxValue = max(series.maxOf { (_, points) -> points.maxOf { it.value } }, 1.0)

    Column(modifier = modifier.fillMaxWidth()) {
        Text(
            "峰值 ${formatValue(maxValue)}${spec.unit}",
            style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )

        androidx.compose.foundation.Canvas(
            modifier = Modifier
                .fillMaxWidth()
                .height(120.dp)
                .padding(top = 8.dp),
        ) {
            val w = size.width
            val h = size.height
            val scaleY = h * 0.9f / maxValue.toFloat()

            series.forEachIndexed { index, (_, points) ->
                val color = palette[index % palette.size]
                val stepX = if (points.size > 1) w / (points.size - 1) else w
                val path = Path()
                points.forEachIndexed { i, p ->
                    val x = i * stepX
                    val y = h - (p.value.toFloat() * scaleY)
                    if (i == 0) path.moveTo(x, y) else path.lineTo(x, y)
                }
                drawPath(
                    path,
                    color = color,
                    style = Stroke(width = 2.dp.toPx(), cap = StrokeCap.Round),
                )
            }
        }

        Row(
            modifier = Modifier.fillMaxWidth().padding(top = 4.dp),
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            AxisLabel(series.first().second.first().label)
            AxisLabel(series.first().second.last().label)
        }

        Column(
            modifier = Modifier.fillMaxWidth().padding(top = 4.dp),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            series.forEachIndexed { index, (name, _) ->
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Box(
                        modifier = Modifier
                            .size(8.dp)
                            .clip(RoundedCornerShape(4.dp))
                            .background(palette[index % palette.size]),
                    )
                    Text(
                        name.ifBlank { "序列 ${index + 1}" },
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }
    }
}

/** 柱状图：等宽柱，按最大值定高，可高亮一根（通常是今天） */
@Composable
private fun BarChart(spec: BarChartSpec, modifier: Modifier = Modifier) {
    val bars = limitPoints(spec.bars, MAX_POINTS)
    if (bars.isEmpty()) {
        EmptyChart(modifier)
        return
    }

    val activeColor = MaterialTheme.colorScheme.primary
    val idleColor = MaterialTheme.colorScheme.primary.copy(alpha = 0.35f)
    val maxValue = max(bars.maxOf { it.value }, 1.0)

    Column(modifier = modifier.fillMaxWidth()) {
        Row(
            modifier = Modifier.fillMaxWidth().height(110.dp),
            horizontalArrangement = Arrangement.spacedBy(4.dp),
            verticalAlignment = Alignment.Bottom,
        ) {
            bars.forEachIndexed { index, bar ->
                Column(
                    modifier = Modifier.weight(1f).fillMaxHeight(),
                    verticalArrangement = Arrangement.Bottom,
                    horizontalAlignment = Alignment.CenterHorizontally,
                ) {
                    // 柱高按比例；0 值也留 2dp，否则那一列会完全消失、看起来像缺数据
                    val fraction = (bar.value / maxValue).toFloat().coerceIn(0f, 1f)
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .height((fraction * 90).dp.coerceAtLeast(2.dp))
                            .clip(RoundedCornerShape(topStart = 3.dp, topEnd = 3.dp))
                            .background(
                                if (index == spec.highlightIndex) activeColor else idleColor,
                            ),
                    )
                    Text(
                        bar.label,
                        style = MaterialTheme.typography.labelSmall,
                        maxLines = 1,
                        overflow = TextOverflow.Clip,
                        color = if (index == spec.highlightIndex) {
                            MaterialTheme.colorScheme.onSurface
                        } else {
                            MaterialTheme.colorScheme.onSurfaceVariant
                        },
                    )
                }
            }
        }

        Text(
            "最高 ${formatValue(bars.maxOf { it.value })}${spec.unit}",
            style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

/** 环形进度：中心文字 + 外圈弧 */
@Composable
private fun ProgressRing(spec: ProgressRingSpec, modifier: Modifier = Modifier) {
    // 插件给的 fraction 未必在 0..1：收敛而不是画一段越界的弧
    val fraction = spec.fraction.coerceIn(0f, 1f)
    val track = MaterialTheme.colorScheme.primary.copy(alpha = 0.15f)
    val arc = MaterialTheme.colorScheme.primary

    Column(
        modifier = modifier.fillMaxWidth(),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Box(contentAlignment = Alignment.Center) {
            androidx.compose.foundation.Canvas(modifier = Modifier.size(96.dp)) {
                val stroke = 10.dp.toPx()
                val inset = stroke / 2
                val arcSize = androidx.compose.ui.geometry.Size(
                    size.width - stroke,
                    size.height - stroke,
                )
                drawArc(
                    color = track,
                    startAngle = -90f,
                    sweepAngle = 360f,
                    useCenter = false,
                    topLeft = Offset(inset, inset),
                    size = arcSize,
                    style = Stroke(width = stroke, cap = StrokeCap.Round),
                )
                if (fraction > 0f) {
                    drawArc(
                        color = arc,
                        startAngle = -90f,
                        sweepAngle = 360f * fraction,
                        useCenter = false,
                        topLeft = Offset(inset, inset),
                        size = arcSize,
                        style = Stroke(width = stroke, cap = StrokeCap.Round),
                    )
                }
            }
            Text(
                spec.centerText,
                style = MaterialTheme.typography.titleSmall,
                fontWeight = FontWeight.SemiBold,
                textAlign = TextAlign.Center,
            )
        }
        spec.subtitle?.let {
            Text(
                it,
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
    }
}

@Composable
private fun EmptyChart(modifier: Modifier) {
    Box(
        modifier = modifier.fillMaxWidth().height(80.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            "暂无数据",
            style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

@Composable
private fun AxisLabel(text: String) {
    Text(
        text,
        style = MaterialTheme.typography.labelSmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
    )
}

/** 数值展示：整数不带小数点，小数留一位，避免「1234.0 步」这种别扭写法 */
private fun formatValue(value: Double): String =
    if (value % 1.0 == 0.0) value.toLong().toString() else String.format("%.1f", value)

/** 图表最多渲染的点数，超出由宿主抽样 */
private const val MAX_POINTS = 60
