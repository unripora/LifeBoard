package com.lifeboard.shared.ui.plugin.detail

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.lifeboard.plugin.api.SheetNode
import com.lifeboard.shared.ui.theme.GlassCard

/**
 * 悬浮窗区块。
 *
 * 页面上只渲染一行入口；点击后把 children 放进悬浮层。这样处理过程、
 * 确认表单这类「平时不该占版面、需要时看全部」的内容就不会把正文挤掉。
 */
@Composable
internal fun RenderSheet(node: SheetNode, context: RenderContext) {
    // 打开状态按节点 id 记忆：插件刷新树（比如会话又来了新消息）时
    // 用户正在看的悬浮窗不该自己关上
    var open by remember(node.id) { mutableStateOf(false) }

    // 测量入口所在卡片的可用宽度：悬浮层要和卡片同宽，
    // 不能按窗口宽算——插件卡片放进页签后可能只占一小块
    BoxWithConstraints(modifier = Modifier.fillMaxWidth()) {
        val cardWidth = maxWidth
        GlassCard(
            modifier = Modifier
                .fillMaxWidth()
                .clickable { open = true },
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(
                    modifier = Modifier.weight(1f),
                    verticalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    Text(node.triggerLabel, style = MaterialTheme.typography.bodySmall)
                    if (node.triggerDetail.isNotBlank()) {
                        Text(
                            node.triggerDetail,
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
                Text(
                    "查看 ›",
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.primary,
                )
            }
        }

        if (open) {
            OverlayDialog(
                title = node.title.ifBlank { node.triggerLabel },
                onDismiss = { open = false },
                panelWidth = cardWidth,
            ) {
                node.children.forEach { RenderNode(it, context) }
            }
        }
    }
}

/**
 * 通用悬浮层。
 *
 * 尺寸规则（插件不参与）：
 * - 宽度 = 调用方卡片宽度（传 null 时给一个安全默认值），桌面窗口拖宽时一起变宽；
 * - 高度上限 = 可用高度的 80%，超出时窗内滚动。
 *
 * 用 `Dialog` 而不是 `Popup`：Dialog 是系统级对话框，焦点陷阱、返回键、
 * 读屏语义都由平台保证，作为通用承载比 Popup 稳。遮罩在安卓端通过
 * `setDimAmount(0f)` 去掉，保持页面不被压暗。
 */
@Composable
internal fun OverlayDialog(
    title: String,
    onDismiss: () -> Unit,
    /** 调用方所在卡片的宽度；null 时用安全默认宽度 */
    panelWidth: Dp? = null,
    content: @Composable () -> Unit,
) {
    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false),
    ) {
        ClearDialogDim()
        BoxWithConstraints(
            modifier = Modifier.fillMaxSize().padding(16.dp),
            contentAlignment = Alignment.Center,
        ) {
            // 桌面用 wrap 内容测窗口，约束可能是无限大，先归一化
            val limitWidth = if (maxWidth != Dp.Infinity) maxWidth else 480.dp
            val limitHeight = if (maxHeight != Dp.Infinity) maxHeight else 720.dp
            val cardWidth = (panelWidth ?: limitWidth).coerceAtMost(limitWidth)
            Surface(
                modifier = Modifier.width(cardWidth).heightIn(max = limitHeight * 0.8f),
                shape = RoundedCornerShape(16.dp),
                color = MaterialTheme.colorScheme.surface,
                tonalElevation = 6.dp,
                shadowElevation = 16.dp,
            ) {
                Column(
                    modifier = Modifier
                        .padding(16.dp)
                        .verticalScroll(rememberScrollState()),
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(title, style = MaterialTheme.typography.titleSmall)
                        TextButton(onClick = onDismiss) { Text("关闭") }
                    }
                    Spacer(Modifier.height(8.dp))
                    content()
                }
            }
        }
    }
}

/**
 * 去掉 Dialog 自带的背景压暗（dim），让悬浮窗只靠阴影区分层级。
 *
 * 平台差异放在 expect/actual 里：安卓能拿到 DialogWindow 设 dimAmount，
 * 桌面没有这个概念，实现为空。
 */

