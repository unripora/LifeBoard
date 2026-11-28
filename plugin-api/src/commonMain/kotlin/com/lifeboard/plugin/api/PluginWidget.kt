package com.lifeboard.plugin.api

/**
 * 插件声明「这张卡片可以放到主界面的页签里」。
 *
 * ## 为什么挂在卡片节点上而不是单独导出
 *
 * 插件详情页与主界面卡片需要是**同一份 UI**：对话卡片在详情页长什么样，
 * 放到页签里就该是什么样。若另开一个 `widgets()` 导出，插件要维护两套树，
 * 迟早会出现「详情页能操作、页签里是旧版」的漂移。
 *
 * 所以标记直接写在 [ColumnNode] 上：带 `widget` 的卡片既是详情页的一块，
 * 也是一个可添加的卡片。宿主按 [id] 从整棵树里找回它。
 *
 * ## 尺寸
 *
 * [WidgetSize.LARGE] 占两列（窄屏一列时仍是一列），[WidgetSize.SMALL] 占一列。
 * 尺寸由插件声明而不是宿主猜：对话需要宽度，状态卡只需要一格。
 *
 * @property id 稳定标识，与插件 id 一起决定「页签里是否已经添加过」
 * @property title 添加卡片弹窗与卡片标题用的名字；为空时用插件名
 * @property size 卡片占的列宽档位
 */
data class PluginWidget(
    val id: String,
    val title: String,
    val size: WidgetSize = WidgetSize.SMALL,
)

/** 卡片宽度档位。宿主按当前列数换算，插件不能写像素 */
enum class WidgetSize {
    /** 占一列 */
    SMALL,

    /** 占两列；列数不足两列时退化为占满一行 */
    LARGE,
}
