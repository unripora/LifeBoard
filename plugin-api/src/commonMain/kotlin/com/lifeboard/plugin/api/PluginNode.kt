package com.lifeboard.plugin.api

/**
 * 详情页 UI 的可组合原语树。
 *
 * ## 为什么从「固定区块列表」改成「树」
 *
 * 旧模型是 9 个封闭区块（`TextBlock` / `StatusCardBlock` / `ButtonRowBlock` /
 * `ChartBlock` / `CustomImageBlock` / `MessageListBlock` / `InputBoxBlock` /
 * `ApprovalBlock` / `ConversationBlock`），插件只能把它们平铺——不能两列并排、
 * 不能在卡片里放一个列表加一个按钮、不能把次要信息折叠起来。
 *
 * 后果是每来一种新的**组合**需求，就只能由宿主新增一个区块类型。旧模型里
 * 已经有三个区块本身就是「组合」的产物（`buttonRow` = 一排按钮、`approval` =
 * 标题 + 一排按钮、`conversation` = 消息列表 + 输入框），这正是组合能力缺失的症状。
 *
 * 树把「组合」收进宿主：节点只有有限的原语，组合方式由插件用 [NodeContainer.children]
 * 表达。新增插件时只有**全新能力类别**（如音视频播放）才需要动宿主。
 *
 * ## 插件仍然不控制视觉
 *
 * 节点里没有一个像素、颜色、字号字段。间距是档位（[Spacing]）、色调是语义
 * （[Tone]）、字号是层级（[Emphasis]），具体映射全部由宿主按主题决定。
 * 这样所有插件的详情页看起来仍是同一个应用。
 *
 * ## 分类为什么按「渲染时的布局约束」而不是按功能
 *
 * [NodeContainer] / [NodeContent] / [NodeInteractive] 回答的是「宿主渲染这一层
 * 需要什么约束」：容器要有 children 并决定排列；内容是叶子；交互要被 busy 禁用。
 * 若按功能分组（「媒体节点」「会话节点」），同一个 `when` 的分支会跨越多个接口，
 * Kotlin 的穷尽性检查就用不上了——而那个检查正是新增节点时防漏的最后一道防线。
 */

/**
 * 树上的一个节点。
 *
 * @property id 插件声明的稳定标识。只用于宿主侧定位（用户自定义排序、诊断），
 *   不参与视觉。缺省时宿主按「类型 + 位置」兜底。
 * @property locked 插件显式要求「本节点不参与拖动排序」。用于紧贴图表的说明文字
 *   这类与上下文强绑定的卡片：被单独拖走会让说明与图表分离。
 */
sealed interface PluginNode {
    val id: String?
    val locked: Boolean
}

/**
 * 容器：接受子节点并决定排列方式。
 *
 * 只有根节点的直接子节点参与拖动排序；容器内部的 children 一律不参与
 * （嵌套排序需要为每个容器维护独立顺序偏好，设置项会指数膨胀，
 * 且插件每次调整结构都会让保存的顺序错位）。
 */
sealed interface NodeContainer : PluginNode {
    val children: List<PluginNode>
}

/** 叶子内容：自己就是一个可渲染单元，不再有子节点 */
sealed interface NodeContent : PluginNode

/**
 * 交互：会产生 actionId + value 回给插件。
 *
 * 与 [NodeContent] 分成两个接口，是因为宿主对它们的处理不同：
 * 交互节点在 [PluginAction] 执行期间（busy）必须禁用，内容节点不受影响。
 */
sealed interface NodeInteractive : PluginNode {
    /** 回传给 [SourcePlugin.onAction] 的标识；为 null 时宿主渲染成禁用态 */
    val actionId: String?
}

// ---------------------------------------------------------------------------
// 容器节点
// ---------------------------------------------------------------------------

/**
 * 纵向排列。
 *
 * @property spacing 间距档位，不是像素值
 * @property card 是否套一层卡片外壳。**这是整棵树里唯一决定「套不套卡片」的字段**，
 *   嵌套容器默认 `false`，从机制上避免卡片套娃（旧实现对每个区块各写一次卡片，
 *   嵌套后两层边框会叠在一起，看起来像表格）
 * @property title 卡片标题；为空则不显示标题行
 * @property widget 非空表示这张卡片可以添加到主界面页签；见 [PluginWidget]
 */
data class ColumnNode(
    override val children: List<PluginNode>,
    val spacing: Spacing = Spacing.NORMAL,
    val card: Boolean = true,
    val title: String = "",
    override val id: String? = null,
    override val locked: Boolean = false,
    val widget: PluginWidget? = null,
) : NodeContainer

/**
 * 横向排列。
 *
 * @property wrap 为 `true` 时窄屏自动折行（一排按钮在手机上会挤爆，折行比压缩字号好）
 */
data class RowNode(
    override val children: List<PluginNode>,
    val spacing: Spacing = Spacing.NORMAL,
    val wrap: Boolean = true,
    override val id: String? = null,
    override val locked: Boolean = false,
) : NodeContainer

/** 纵向留白。高度档位化，插件不能写具体 dp */
data class SpacerNode(
    val size: Spacing = Spacing.NORMAL,
    override val id: String? = null,
    override val locked: Boolean = false,
) : NodeContent

/** 分隔线。用于卡片内部划分组，替代「卡片里再套一张卡片」 */
data class DividerNode(
    override val id: String? = null,
    override val locked: Boolean = false,
) : NodeContent

/**
 * 可折叠区块。
 *
 * @property collapsed 初始是否折叠。展开状态由宿主持有，插件每次刷新可重置
 * @property summary 折叠时标题右侧的一行摘要（如「3 项」），让用户知道里面有什么
 */
data class CollapsibleNode(
    val title: String,
    override val children: List<PluginNode>,
    val collapsed: Boolean = true,
    val summary: String = "",
    override val id: String? = null,
    override val locked: Boolean = false,
) : NodeContainer

/**
 * 悬浮窗区块：页面上只留一行入口，点击后把 [children] 放进悬浮层展示。
 *
 * 与 [CollapsibleNode] 的分工：折叠块是「就地展开」，内容仍占页面高度；
 * 悬浮窗是「按需覆盖」，适合处理过程、确认表单这类平时不该占版面的内容。
 *
 * 悬浮层尺寸由宿主决定：手机为屏宽减固定边距，桌面与详情页卡片同宽，
 * 高度上限为可用高度的 80%，超出时窗内滚动。插件不参与像素决策。
 *
 * @property title 悬浮窗标题
 * @property triggerLabel 入口那一行文案（如「查看处理过程」）
 * @property triggerDetail 入口右侧的次要信息（如「12 步」）；空则不显示
 */
data class SheetNode(
    val title: String,
    val triggerLabel: String,
    override val children: List<PluginNode>,
    val triggerDetail: String = "",
    override val id: String? = null,
    override val locked: Boolean = false,
) : NodeContainer

/**
 * 条件容器：按布尔绑定决定渲染 [children] 还是 [fallback]。
 *
 * 条件只支持数据绑定，不支持表达式（见 `Bound` 的约定）：插件想表达更复杂的
 * 判断，就在下一次 `detailUi` 里给出结果，而不是让宿主实现一套表达式语言。
 *
 * 条件变化时宿主只重组这一支，不重推整棵树——这正是它相对「插件每次重算整页」
 * 的价值。绑定不可用时按 [fallback] 处理，与「数据没来」的直觉一致。
 *
 * @property condition 条件绑定；静态值同样可用（便于插件先在本地调试）
 * @property children 条件为真时渲染的子树
 * @property fallback 条件为假时渲染的子树；为空则不渲染任何内容
 */
data class WhenNode(
    val condition: Bound<Boolean>,
    override val children: List<PluginNode>,
    val fallback: List<PluginNode> = emptyList(),
    override val id: String? = null,
    override val locked: Boolean = false,
) : NodeContainer

/**
 * 网格：固定列数、等宽排列子节点。
 *
 * 为什么是**非 lazy** 的固定列：卡片内嵌滚动列表会与外层页面滚动冲突，
 * 而网格里的内容量（几张状态卡）本来就不需要虚拟化。行数由子节点数量决定，
 * 最后一行不足时左对齐。
 *
 * 列数由插件指定（1–4），两端一致跟随，不做设备断点：同一张卡在手机与桌面
 * 应该是同一种信息密度，而不是「手机上两列、桌面上四列」的另一种布局。
 *
 * @property columns 列数，越界由宿主收敛到 1..4
 * @property spacing 单元格间距档位
 */
data class GridNode(
    val columns: Int = 2,
    override val children: List<PluginNode>,
    val spacing: Spacing = Spacing.NORMAL,
    override val id: String? = null,
    override val locked: Boolean = false,
) : NodeContainer

/**
 * 页签容器：直接子节点各是一个页签。
 *
 * 子节点是 `column` 时取它的 `title` 作页签名、`children` 作内容；出现在详情页
 * 根上时由前端提升为页面级页签，嵌套在卡片里时就地切换。
 */
data class TabsNode(
    override val children: List<PluginNode>,
    override val id: String? = null,
    override val locked: Boolean = false,
) : NodeContainer

// ---------------------------------------------------------------------------
// 内容节点
// ---------------------------------------------------------------------------

/**
 * 一段文字。
 *
 * @property body 支持绑定到宿主数据源（如会话状态文案），见 [Bound]
 * @property emphasis 文字层级；宿主持有三级到实际字号/字重的映射
 * @property card 是否套一层卡片外壳。默认 `true` 保持既有观感；
 *   想要「一段不带边框的说明文字」时置 `false`——这是修正：
 *   早先 [ColumnNode.card] 的约定是「整棵树里唯一决定套不套卡片的字段」，
 *   而本节点无条件套卡片与之矛盾，导致嵌套在卡片里的文字出现两层边框
 */
data class TextNode(
    val title: String = "",
    val body: Bound<String> = Bound.Static(""),
    val tone: Tone = Tone.NEUTRAL,
    val emphasis: Emphasis = Emphasis.BODY,
    val card: Boolean = true,
    override val id: String? = null,
    override val locked: Boolean = false,
) : NodeContent

/**
 * 一张状态卡：左边标签，右边值。
 *
 * 用于「同步状态」「上次成功时间」这类一眼要看到结果的信息，不适合放长文本
 * （长文本用 [TextNode]，否则卡片会被撑成一段话）。
 */
data class StatusCardNode(
    val label: String,
    val value: Bound<String>,
    val tone: Tone = Tone.NEUTRAL,
    val detail: String = "",
    override val id: String? = null,
    override val locked: Boolean = false,
) : NodeContent

/**
 * 图表。内置模板优先于 [ImageNode] 自绘：一次实现所有插件受益，且自动跟随深浅色。
 *
 * @property title 图表标题；为空则不显示标题行
 * @property widget 非空表示这张图表可以添加到主界面页签；见 [PluginWidget]
 */
data class ChartNode(
    val chart: ChartSpec,
    val title: String = "",
    override val id: String? = null,
    override val locked: Boolean = false,
    val widget: PluginWidget? = null,
) : NodeContent

/**
 * 图片，以 `data:image/...;base64,...` 形式给出。
 *
 * @property aspectRatio 宽高比，宿主按它占位，避免图片加载完成后页面跳动
 */
data class ImageNode(
    val dataUri: String,
    val aspectRatio: Float = 1.6f,
    val contentDescription: String = "",
    override val id: String? = null,
    override val locked: Boolean = false,
) : NodeContent

/**
 * 线性进度。
 *
 * 与 [ProgressRingSpec] 并存而不是合并：环形用于「一张卡的中心数据」，
 * 线性用于「这一项做到多少了」这种窄条场景，两者占的版面形状不同，
 * 不是同一件事的两种画法。
 *
 * @property fraction 0..1，越界由宿主收敛
 */
data class ProgressNode(
    val fraction: Float,
    val label: String = "",
    val valueText: String = "",
    val tone: Tone = Tone.NEUTRAL,
    override val id: String? = null,
    override val locked: Boolean = false,
) : NodeContent

/**
 * 代码块。等宽字体、横向滚动，背景色由宿主决定。
 *
 * 没有 `language` 字段：宿主不做语法高亮，存一个不用的字段比不提供更误导。
 * 需要标注语言时，用 [TextNode] 的标题行写「示例（Kotlin）」即可。
 */
data class CodeNode(
    val code: String,
    override val id: String? = null,
    override val locked: Boolean = false,
) : NodeContent

/**
 * 宿主不认识的节点。
 *
 * 旧实现对未知 `type` 是**静默丢弃**，用户看到的是「插件说的东西少了一块」，
 * 没有任何线索。改为渲染一个弱化占位（「此端暂不支持：xxx」）：用户能明白
 * 「这里本来有东西，是 App 太旧」，而不是以为插件坏了。
 *
 * @property type 插件声明的原始 type，仅用于诊断文案
 */
data class UnsupportedNode(
    val type: String,
    override val id: String? = null,
    override val locked: Boolean = false,
) : NodeContent

// ---------------------------------------------------------------------------
// 集合类节点
// ---------------------------------------------------------------------------

/**
 * 列表：一组条目，每条由插件自己给内容。
 *
 * ## 为什么 items 是「子节点」而不是预定义字段
 *
 * 预定义字段（`{title, subtitle, trailing}`）在第二个插件就不够用：健康插件要
 * 「日期 + 数值 + 单位」，对话插件要「角色 + 正文 + 时间」，第三种需求一来就得
 * 加字段，而加字段要同时动契约、宿主与 TS 声明三处。
 *
 * 子节点让列表项复用所有内容节点，宿主只负责「项间距 + 分隔线 + 滚动」。
 *
 * ## 为什么不是 `List<PluginNode>` 里放 [RowNode]
 *
 * 两层结构（`List<List<PluginNode>>`）让宿主能插入分隔线与稳定的「第 i 项」key。
 * 若压成一层，列表项的 key 就变成 RowNode 的 id，插件不给 id 时滚动会错位。
 *
 * @property items 静态条目，或绑定到宿主数据源（如会话消息）。**二选一**
 * @property maxHeightDp 超过后内部滚动；0 表示不限制（跟随内容）
 * @property emptyHint 无条目时的提示文案
 * @property itemActionId 非空时**整行可点**，点击后以 `onAction(itemActionId, 该项的 itemPayload)` 回传。
 *   列表项没有统一的地方放点击入口：插件想用行内按钮表达「删掉这一项」，
 *   也需要能表达「选中这一项」。行内有按钮时，按钮点击优先于整行点击
 * @property itemPayloads 与 [items] 逐项对应的回传值。**长度不匹配时按空串处理**，
 *   宿主不会因此丢弃整张列表。绑定到数据源时该字段被忽略
 */
data class ListNode(
    val items: Bound<List<List<PluginNode>>> = Bound.Static(emptyList()),
    val dense: Boolean = false,
    val separator: Boolean = true,
    val maxHeightDp: Int = 0,
    val emptyHint: String = "暂无内容",
    val itemActionId: String? = null,
    val itemPayloads: List<String> = emptyList(),
    override val id: String? = null,
    override val locked: Boolean = false,
) : NodeContent

/**
 * 信息流节点：一组可点条目（RSS、动态、消息列表等）。
 *
 * 条目字段与 Web 端 `NodeFeed` / `feedItemsOf` 对齐；行带 [FeedItem.launchRoute]
 * 时点击交给宿主打开沉浸页站内位置，否则回传 `actionId` + `payload`。
 */
data class FeedNode(
    val feedItems: List<FeedItem> = emptyList(),
    val actionId: String? = null,
    val emptyHint: String = "暂无内容",
    override val id: String? = null,
    override val locked: Boolean = false,
) : NodeContent

/** `feed` 节点的一条条目；空标题/空摘要由前端过滤 */
data class FeedItem(
    val id: String? = null,
    val title: String = "",
    val subtitle: String = "",
    /** Unix 毫秒；<= 0 表示没有时间 */
    val timestamp: Long = 0L,
    /** 缩略图地址；只接受 https: 与 data:image 内联图片，过滤在前端完成 */
    val thumbnailUri: String = "",
    val actionId: String? = null,
    val payload: String? = null,
    val launchRoute: String? = null,
)

/** 表格。单元格是纯文本——表格里放富内容会立刻超出「表格」的表达力 */
data class TableNode(
    val columns: List<TableColumn>,
    val rows: List<List<String>>,
    override val id: String? = null,
    override val locked: Boolean = false,
) : NodeContent

/** @property weight 列宽权重，`<= 0` 表示按内容自适应 */
data class TableColumn(
    val title: String,
    val weight: Float = 0f,
    val align: Align = Align.START,
)

/** 键值对组：比一排状态卡更紧凑 */
data class KeyValueNode(
    val entries: List<KeyValue>,
    override val id: String? = null,
    override val locked: Boolean = false,
) : NodeContent

data class KeyValue(
    val key: String,
    val value: String,
    val tone: Tone = Tone.NEUTRAL,
)

// 对话节点（`ChatNode`）与消息值类型（`ChatMessage`）见 PluginChatNode.kt 与 PluginUi.kt；
// 清单选择节点（`PickerNode` / `PickerCandidate` / `PickerMode`）见 PluginChatNode.kt。
// 这两组从本文件拆出去是为了守住「单文件不超过 500 行」的约定，包名不变，
// 插件的使用方式与导入完全一致。

// ---------------------------------------------------------------------------
// 交互节点
// ---------------------------------------------------------------------------

/**
 * 按钮。
 *
 * [actionId] 为空时宿主渲染成**禁用态**而不是丢弃：丢弃会让插件「少了一个按钮」
 * 却不自知，禁用至少看得见。
 *
 * @property payload 点击时回传给 [SourcePlugin.onAction] 的固定 value。
 *   多个按钮共用一个 actionId 时用它区分
 */
data class ButtonNode(
    val label: String,
    override val actionId: String? = null,
    val primary: Boolean = false,
    val enabled: Boolean = true,
    val payload: String? = null,
    /**
     * 宿主级入口：`surface` 表示点击后由宿主按实例解析地址并打开沉浸页，
     * 不回调 onAction。适合「详情页放概览、完整功能去自己的网页」的插件。
     */
    val launch: String? = null,
    /**
     * 配合 [launch] 的站内位置（如 `#/t/123`）。
     *
     * 宿主只做透传：原样交给 `webPage(route)`，由插件拼进自己返回的地址——
     * 站点路由形态只有插件知道，宿主不猜。
     */
    val launchRoute: String? = null,
    override val id: String? = null,
    override val locked: Boolean = true,
) : NodeInteractive

/**
 * 文本输入。
 *
 * 提交时宿主把用户输入回传给 [SourcePlugin.onAction]，或按 [submitTo] 直接投给
 * 绑定数据源（会话就是这样收输入的）。宿主不替插件清空语义——输入框内容由宿主
 * 清空，但插件应在下一次 `detailUi` 里体现这条输入。
 *
 * @property submitTo 非空时提交**不进** `onAction`，而是投给该绑定源。
 *   值为 `false` 表示源不支持写入，此时退回 `onAction`
 */
data class InputNode(
    override val actionId: String?,
    val placeholder: String = "输入内容",
    val submitLabel: String = "提交",
    val multiline: Boolean = true,
    val enabled: Bound<Boolean> = Bound.Static(true),
    val submitTo: BindingRef? = null,
    override val id: String? = null,
    override val locked: Boolean = true,
) : NodeInteractive

/**
 * 下拉选择。
 *
 * ## value 回传格式
 *
 * - 单选：`onAction(actionId, option.value)`
 * - 多选：`onAction(actionId, JSON 数组文本)`，如 `["a","c"]`。
 *   不用逗号拼接，因为选项 value 本身可能含逗号，拼接后无法无歧义还原
 *
 * ## 选区为什么由插件给（`selectedValues`）
 *
 * 早先选区只能由宿主内部 `remember(actionId)` 持有：节点树每次重建（插件刷新
 * 一次 `detailUi`）选区就丢，用户看到「我明明选过了」。加上 [selectedValues] 后，
 * 插件在每次返回的树里写明「现在选中的是哪几项」，选区就由插件的数据决定，
 * 树重建也不会丢。
 *
 * **不给 `selectedValues`（留空）时退回旧语义**：由宿主内部记忆，适合
 * 「选了立刻提交、不需要回显」的单选场景。
 *
 * 选项本身是静态列表；「从数据源里挑一项」请用 [PickerNode]，两者分工：
 * `select` 表达「在一组固定选项里切」，`picker` 表达「从动态清单里选」。
 *
 * @property submitLabel 非空时出现确认按钮（多选必需；单选留空=选中即提交）
 * @property selectedValues 已选中的选项 value；为空表示不受控
 */
data class SelectNode(
    override val actionId: String?,
    val options: List<SelectOption>,
    val label: String = "",
    val multiple: Boolean = false,
    val submitLabel: String = "",
    val enabled: Boolean = true,
    val selectedValues: List<String> = emptyList(),
    override val id: String? = null,
    override val locked: Boolean = true,
) : NodeInteractive

/**
 * @property value 选项的机器可读值，**必填**；为空则该选项被丢弃
 * @property payload 随提交一并回传的结构化数据（如该项对应的会话 id）。
 *   单选且整项回传时插件直接拿 `value` 就够；多选回传的是数组，
 *   想同时拿到「每项的附加信息」就用 `payload` 作为 value 的另一半
 */
data class SelectOption(
    val value: String,
    val label: String = "",
    val payload: String? = null,
)

/**
 * 开关。value 回传 `"true"` / `"false"`。
 *
 * 用字面量而不是 `null`：开关的「关」是一个有意义的值，用 null 表达会与
 * 「按钮点击」撞在一起。
 */
data class ToggleNode(
    override val actionId: String?,
    val label: String,
    val checked: Boolean = false,
    val enabled: Boolean = true,
    override val id: String? = null,
    override val locked: Boolean = true,
) : NodeInteractive

/**
 * 数值滑块。
 *
 * ## 提交时机：松手，不是拖动中
 *
 * 拖动中每一帧都回传会让插件被高频率调用（一次拖动几十次动作），既浪费
 * 又会让界面在「本地值 / 插件回传值」之间抖动。宿主在松手时提交一次，
 * 拖动过程只改本地状态。
 *
 * ## 回传格式
 *
 * `onAction(actionId, 数值文本)`，与按钮/开关走同一条动作通道。数值文本
 * 不补无意义的小数位（`50` 而不是 `50.0`），插件直接解析即可。
 *
 * @property min 最小值
 * @property max 最大值；小于 [min] 时由宿主按 `min` 处理
 * @property step 步长；`<= 0` 表示连续滑动，否则按步长吸附
 * @property value 当前值，由插件给出（受控）；越界由宿主收敛
 * @property unit 数值后缀，如「%」「℃」
 */
data class SliderNode(
    override val actionId: String?,
    val label: String = "",
    val min: Double = 0.0,
    val max: Double = 1.0,
    val step: Double = 0.0,
    val value: Double = 0.0,
    val unit: String = "",
    val enabled: Boolean = true,
    override val id: String? = null,
    override val locked: Boolean = true,
) : NodeInteractive

// ---------------------------------------------------------------------------
// 媒体节点（本期只定义类型，宿主降级渲染）
// ---------------------------------------------------------------------------

/**
 * 音频。
 *
 * ## 为什么现在就定义
 *
 * 节点类型是联合类型的一部分。等宿主实现播放器时再加，意味着插件要等宿主发版
 * 才能写；提前定义好，插件可以先把 UI 发出去——用户在旧宿主上看到「暂不支持」，
 * 在新宿主上就有播放器。
 *
 * ## 地址限制
 *
 * `source` 只允许 `https://` 或 `data:`。校验在**解析期**做，不留到渲染期：
 * Android 9+ 默认拦明文 HTTP，与其将来带着这个漏洞上线，不如现在就拒绝。
 */
data class AudioNode(
    val source: String,
    val title: String = "",
    val subtitle: String = "",
    val durationSeconds: Int = 0,
    override val id: String? = null,
    override val locked: Boolean = false,
) : NodeContent

/**
 * 视频。
 *
 * @property posterDataUri 封面图，`data:` 形式；视频占版面大，必须先占位防跳动
 * @property autoplay 默认 `false`：自动播放是最容易被用户讨厌的行为
 */
data class VideoNode(
    val source: String,
    val posterDataUri: String = "",
    val aspectRatio: Float = 1.778f,
    val title: String = "",
    val autoplay: Boolean = false,
    override val id: String? = null,
    override val locked: Boolean = false,
) : NodeContent

// ---------------------------------------------------------------------------
// 枚举
// ---------------------------------------------------------------------------

/** 间距档位。宿主按设计系统映射到具体 dp，插件不能直接写像素 */
enum class Spacing {
    NONE,
    COMPACT,
    NORMAL,
    LOOSE,
}

/** 文字层级。宿主映射到 typography 的标题/正文/说明三档 */
enum class Emphasis {
    HEADING,
    BODY,
    CAPTION,
}

/** 水平对齐 */
enum class Align {
    START,
    CENTER,
    END,
}
