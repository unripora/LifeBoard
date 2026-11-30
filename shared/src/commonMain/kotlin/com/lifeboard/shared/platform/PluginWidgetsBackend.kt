package com.lifeboard.shared.platform

import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import com.lifeboard.plugin.api.ActionResult
import com.lifeboard.plugin.api.PluginNode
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
     * 取某张卡片当前的节点子树。
     *
     * 与 [Render] 取的是同一份数据：调用插件的 `detailUi`，再按 `widgetId` 找回
     * 声明为 widget 的那个节点。Web 壳没有 Compose 渲染器，只能消费这棵树的 JSON，
     * 所以把「找子树」单独抽成可挂起方法，避免两端各写一遍查找逻辑。
     *
     * @return 插件缺失、未信任或已移除该 widget 时返回 null，由调用方显示降级文案
     */
    suspend fun tree(pluginId: String, widgetId: String): PluginNode?

    /**
     * 执行卡片里的一个交互。
     *
     * 与详情页走同一条 [com.lifeboard.shared.platform.PluginInvoker.onAction] 通道，
     * 不另开入口：动作的判定（触发器同步、刷新界面）在插件侧只应有一套语义。
     */
    suspend fun action(pluginId: String, actionId: String, value: String?): ActionResult

    /**
     * 把用户输入投给插件的会话源（M6，chat composer）。
     *
     * 与 [action] 的区别：动作是「一次插件调用」，会话输入投给常驻连接，插件在
     * 下一次推送里体现这条消息。未连接或源不支持写入时返回 `false`。
     */
    suspend fun submitSession(pluginId: String, key: String, text: String): Boolean = false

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
