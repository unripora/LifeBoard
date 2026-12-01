package com.lifeboard.plugin.api

/**
 * 详情页 UI 里被新节点树复用的**值类型**。
 *
 * ## 这个文件只剩值类型
 *
 * 早期这里是 9 个封闭区块（`UiBlock` 及其实现）。它们已被可组合原语树
 * [PluginNode] 取代——区块只能平铺，无法表达「两列并排」「卡片里放列表 + 按钮」
 * 「可折叠的次要信息」，而每加一种组合需求就得由宿主新增一个区块类型。
 *
 * 保留下来的这些不是「区块」，而是节点与插件共同使用的**数据形状**：
 * 色调、图表规格、聊天消息。它们与「怎么排布」无关，所以不必随树结构变化。
 *
 * ## 谁控制表现
 *
 * 颜色、字体、间距全部由宿主决定，插件只说语义（如 [Tone.ERROR]）。
 * 这样所有插件的详情页看起来是同一个应用，而不是一堆嵌入的小程序。
 */

/** 语义色调，具体颜色由宿主按主题决定 */
enum class Tone {
    /** 普通信息 */
    NEUTRAL,

    /** 一切正常 */
    OK,

    /** 需要用户注意但不影响使用 */
    WARN,

    /** 出错，或用不了 */
    ERROR,
}

/**
 * 宿主内置图表。
 *
 * 优先用这些模板而不是让插件自绘图片：模板由宿主一次实现、所有插件受益，
 * 且自动跟随深浅色。自绘是每个插件各自造轮子，风格也难统一。
 */
sealed interface ChartSpec

/**
 * 折线图。
 *
 * [points] 是「横轴标签 → 值」。宿主会限制点数上限（超出按等距抽样），
 * 插件不必自己截断，但也不该传几千个点——那不是给人看的。
 */
data class LineChartSpec(
    val points: List<ChartPoint>,
    val unit: String = "",
    /**
     * 多序列叠加。为空时按 [points] 画单条线（旧插件零改动）。
     *
     * 提供它之后 [points] 只作为兜底，宿主优先渲染 [series]：
     * 插件常把「最近 30 天步数 / 睡眠」放同一张图对比，单序列字段表达不了。
     */
    val series: List<ChartSeries> = emptyList(),
) : ChartSpec

/**
 * 折线图里的一条序列。
 *
 * @property name 图例名称
 * @property points 该序列的点，长度不要求与其它序列一致（宿主按各自点数画）
 */
data class ChartSeries(
    val name: String,
    val points: List<ChartPoint>,
)

/**
 * 柱状图。
 *
 * @property highlightIndex 高亮第几根（如「今天」），-1 表示都不高亮
 */
data class BarChartSpec(
    val bars: List<ChartPoint>,
    val unit: String = "",
    val highlightIndex: Int = -1,
) : ChartSpec

/**
 * 环形进度。
 *
 * @property fraction 0..1，超出范围由宿主收敛，避免画出越界的弧
 */
data class ProgressRingSpec(
    val fraction: Float,
    val centerText: String,
    val subtitle: String? = null,
) : ChartSpec

/**
 * 构成条：按类别拆时长（如睡眠深/浅/REM/清醒），画成一条水平堆叠条。
 *
 * 与 [BarChartSpec] 的区别是「各段加起来等于整体」。`minutes` 为 0 的段宿主跳过。
 *
 * @property totalText 总计文案；为 null 时宿主按各段之和自动生成
 */
data class StageChartSpec(
    val stages: List<StageSegment>,
    val totalText: String? = null,
) : ChartSpec

/** 构成条的一段 */
data class StageSegment(
    val label: String,
    val minutes: Double,
)

/** 图表上的一个数据点 */
data class ChartPoint(
    val label: String,
    val value: Double,
)

/**
 * 一条消息。
 *
 * 用于 [ChatNode] 的静态历史记录，以及 [ListNode] 绑定到会话消息源时由宿主填充。
 *
 * @property role 决定气泡样式；[ChatRole.SYSTEM] 用于「已连接」「对方正在处理」这类提示
 * @property text 消息正文（纯文本；富文本不在本轮范围内）
 * @property id 消息的稳定标识，宿主据此去重与定位。插件不给时宿主按「下标 + 角色 + 正文」
 *   兜底生成：留空是安全的，但同一段历史在两次 `detailUi` 里顺序变化时，
 *   兜底 id 也会跟着变，因此**跨刷新要保持同一条消息的视觉稳定就应当自己给 id**
 * @property turnId 轮次标识：同一轮问答（用户问 + 对方答 + 系统提示）共用一个值。
 *   宿主用它在轮次之间插入分隔，让用户看出「这一组是一问一答」。
 *   留空表示不分组，按角色连续合并处理即可
 * @property pending 消息尚未完成（流式输出中或等待回复），宿主会给出进行中的视觉提示
 * @property timeLabel 展示用时间文案，由插件按自己的协议格式化；为空则不显示
 */
data class ChatMessage(
    val role: ChatRole,
    val text: String,
    val id: String = "",
    val turnId: String = "",
    val timeLabel: String? = null,
    val pending: Boolean = false,
    /**
     * 可折叠的补充信息：工具调用记录、思考片段等「处理过程」。
     *
     * 这些内容不属于对话正文，但不该被静默丢掉——用户排查问题时要能展开看。
     * 宿主默认折叠，[text] 为空而 [detail] 非空时整条按「处理过程」呈现。
     */
    val detail: String = "",
)

/** 消息角色 */
enum class ChatRole {
    /** 用户自己说的 */
    USER,

    /** 对方（Agent / 服务端）说的 */
    ASSISTANT,

    /** 系统提示，不属于任何一方 */
    SYSTEM,
}
