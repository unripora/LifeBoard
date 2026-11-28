package com.lifeboard.plugin.api

/**
 * 一组需要用户回答的问题（DSH 的 `ask_user_question` / plan-review）。
 *
 * ## 为什么不是「每个选项一个 select」
 *
 * 一个工具调用可以一次问多道题，而协议要求**一次提交覆盖全部题**
 * （`answers` 里每道题各有一条）。若拆成多个 `select` 各提交一次，
 * 宿主没有办法替插件把多个控件的状态汇总成一次回传，插件也拿不到
 * 「用户对第一题已经选了，但对第二题还没选」的中间态。
 *
 * 所以整个问答是一张卡片：宿主负责收集全部题的答案，只在用户点提交时
 * 一次性回传。回传的 `value` 是 JSON 文本：
 *
 * ```json
 * {"callId":"...","answers":[{"id":"q1","selected":["Yes"],"custom":""}]}
 * ```
 *
 * ## 选项是文案不是下标
 *
 * `selected` 里放的是选项的 `label` 原文，与 DSH 协议的答案格式一致。
 * 宿主不做「第几个选项」的映射：插件给的选项顺序可能变，下标会漂。
 *
 * @property callId 工具调用标识，原样带回给插件用于回复对应的 pending 请求
 * @property questions 题目列表；为空时渲染层整块不显示
 * @property title 卡片标题；为空则用「需要你确认」这类通用文案
 * @property submitLabel 提交按钮文案
 */
data class QuestionNode(
    val callId: String,
    override val actionId: String?,
    val questions: List<QuestionItem>,
    val title: String = "",
    val submitLabel: String = "提交",
    override val id: String? = null,
    override val locked: Boolean = true,
) : NodeInteractive

/**
 * 一道题。
 *
 * @property id 题目标识，答案里按它回填
 * @property question 题面
 * @property detail 补充说明，可为空
 * @property header 分组小标题，可为空
 * @property options 可选项；为空时只能填自定义答案
 * @property multiSelect 是否可多选，默认单选
 * @property allowCustom 是否允许在选项之外填写文字。审批类问题应置 `false`：
 *   批准/拒绝是固定语义，放一个自由输入框只会让人不知道该填什么
 */
data class QuestionItem(
    val id: String,
    val question: String,
    val detail: String = "",
    val header: String = "",
    val options: List<QuestionOption> = emptyList(),
    val multiSelect: Boolean = false,
    val allowCustom: Boolean = true,
)

/**
 * 一个可选项。
 *
 * @property label 选项文案，**也是回传给插件的值**
 * @property description 补充说明，可为空
 */
data class QuestionOption(
    val label: String,
    val description: String = "",
)
