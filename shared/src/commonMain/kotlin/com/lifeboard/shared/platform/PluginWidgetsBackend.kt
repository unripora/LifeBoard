package com.lifeboard.shared.platform

import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import com.lifeboard.plugin.api.WidgetSize

/**
 * 一个可添加到页签的插件卡片。
 *
 * 由插件在 `detailUi` 的 `ColumnNode.widget` 里声明；宿主只负责列出名字与尺寸，
 * 不缓存 UI 内容——真正渲染时再调一次 `detailUi` 取子树。
 */
data class PluginWidgetEntry(
    val pluginId: String,
    val pluginName: String,
    val widgetId: String,
    val title: String,
    val size: WidgetSize,
)

/**
 * 插件卡片在「添加卡片」与主界面里的入口。
 *
 * ## 为什么是一个平台后端而不是界面层直接调插件
 *
 * `PanelScreen` 在 `commonMain`，而插件渲染层（节点树、会话绑定）在 `jvmMain`。
 * 让共享界面直接依赖 JVM 插件栈会把 Android 专属的装配细节拖进来；
 * 抽成这个接口后，两端各自注入同一份 JVM 实现（`SharedPluginWidgetsBackend`），
 * 测试里也可以给一个空实现。
 *
 * 未注入（`null`）时界面隐藏「插件卡片」入口，不画一个点了没反应的按钮。
 */
interface PluginWidgetsBackend {

    /**
     * 列出当前所有已安装且可信插件声明的卡片。
     *
     * 需要实际调用各插件的 `detailUi`，因此是挂起函数；实现方应自行限时，
     * 某个插件卡住不能让「添加卡片」弹窗一直转圈。
     */
    suspend fun listWidgets(): List<PluginWidgetEntry>

    /**
     * 在页签里渲染一张插件卡片。
     *
     * @param pluginId 插件包 id
     * @param widgetId 插件声明的 widget id
     * @param modifier 由页签布局给出的宽度约束（大卡跨两列时更宽）
     */
    @Composable
    fun Render(pluginId: String, widgetId: String, modifier: Modifier)
}
