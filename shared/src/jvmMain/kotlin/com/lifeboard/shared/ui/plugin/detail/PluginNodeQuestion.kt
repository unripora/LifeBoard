package com.lifeboard.shared.ui.plugin.detail

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import com.lifeboard.plugin.api.QuestionItem
import com.lifeboard.plugin.api.QuestionNode
import com.lifeboard.plugin.api.QuestionOption
import com.lifeboard.shared.ui.theme.GlassCard
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray

/**
 * 一组需要用户回答的问题。
 *
 * ## 为什么整张卡只有一个提交按钮
 *
 * 一个工具调用可能一次问好几道题，而协议要求一次提交覆盖全部题。
 * 若每题各自提交，插件只能一条条回，用户会看到「第一题提交了、第二题还在等」
 * 这样的中间态，而服务端要的是一整批。所以选区先在本地积累，
 * 点提交时统一回传。
 *
 * ## 提交格式
 *
 * `{"callId":"...","answers":[{"id":"q1","selected":["Yes"],"custom":"..."}]}`
 *
 * `selected` 是选项 label 原文；`custom` 只在用户真的填了文字时出现。
 *
 * ## 状态归属
 *
 * 选区按 `callId` 记忆：插件刷新树（同一问题）时保留用户已经点过的选项。
 * 问题换了一个 callId 就是新的一张卡，旧输入不串。
 */
@Composable
internal fun RenderQuestion(node: QuestionNode, context: RenderContext) {
    var selected by remember(node.callId) { mutableStateOf(emptyMap<String, Set<String>>()) }
    var custom by remember(node.callId) { mutableStateOf(emptyMap<String, String>()) }

    val enabled = !context.busy && !node.actionId.isNullOrBlank()
    val complete = node.questions.all { question ->
        selected[question.id].orEmpty().isNotEmpty() || custom[question.id].orEmpty().isNotBlank()
    }

    fun submit() {
        val actionId = node.actionId ?: return
        val answers = buildJsonArray {
            node.questions.forEach { question ->
                add(buildJsonObject {
                    put("id", question.id)
                    putJsonArray("selected") {
                        selected[question.id].orEmpty().forEach { add(it) }
                    }
                    custom[question.id]?.trim()?.takeIf { it.isNotEmpty() }?.let { put("custom", it) }
                })
            }
        }
        val payload = buildJsonObject {
            put("callId", node.callId)
            put("answers", answers)
        }
        context.onAction(actionId, payload.toString())
    }

    GlassCard(modifier = Modifier.fillMaxWidth()) {
        Text(
            node.title.ifBlank { "需要你确认" },
            style = MaterialTheme.typography.titleSmall,
        )
        node.questions.forEach { question ->
            QuestionBlock(
                question = question,
                selected = selected[question.id].orEmpty(),
                custom = custom[question.id].orEmpty(),
                enabled = enabled,
                onToggle = { label ->
                    selected = selected + (question.id to toggleSelection(question, selected[question.id].orEmpty(), label))
                },
                onCustom = { text -> custom = custom + (question.id to text) },
            )
        }
        if (!complete) {
            Text(
                "请为每道题选择一项，或填写「其他」。",
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        Button(onClick = ::submit, enabled = enabled && complete) {
            Text(node.submitLabel)
        }
    }
}

@Composable
private fun QuestionBlock(
    question: QuestionItem,
    selected: Set<String>,
    custom: String,
    enabled: Boolean,
    onToggle: (String) -> Unit,
    onCustom: (String) -> Unit,
) {
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        if (question.header.isNotBlank()) {
            Text(
                question.header,
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        Text(question.question, style = MaterialTheme.typography.bodyMedium)
        if (question.detail.isNotBlank()) {
            Text(
                question.detail,
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        question.options.forEach { option ->
            QuestionOptionRow(
                option = option,
                selected = option.label in selected,
                multiSelect = question.multiSelect,
                enabled = enabled,
                onClick = { onToggle(option.label) },
            )
        }
        if (question.allowCustom) {
            OutlinedTextField(
                value = custom,
                onValueChange = onCustom,
                modifier = Modifier.fillMaxWidth(),
                enabled = enabled,
                singleLine = true,
                label = { Text("其他（可选）") },
                placeholder = { Text("不在以上选项里时填写") },
                textStyle = MaterialTheme.typography.bodySmall,
            )
        }
    }
}

@Composable
private fun QuestionOptionRow(
    option: QuestionOption,
    selected: Boolean,
    multiSelect: Boolean,
    enabled: Boolean,
    onClick: () -> Unit,
) {
    val colors = MaterialTheme.colorScheme
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(enabled = enabled, onClick = onClick)
            .background(
                if (selected) colors.secondaryContainer.copy(alpha = 0.5f) else Color.Transparent,
                RoundedCornerShape(8.dp),
            )
            .padding(horizontal = 8.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        // 与 picker 一致：用文字标记代替 RadioButton/Checkbox，桌面端不引 material-icons
        Text(
            if (selected) "●" else if (multiSelect) "○" else "",
            style = MaterialTheme.typography.labelSmall,
            color = if (selected) colors.primary else colors.onSurfaceVariant,
        )
        Column(modifier = Modifier.weight(1f)) {
            Text(option.label, style = MaterialTheme.typography.bodySmall)
            if (option.description.isNotBlank()) {
                Text(
                    option.description,
                    style = MaterialTheme.typography.labelSmall,
                    color = colors.onSurfaceVariant,
                )
            }
        }
    }
}

/** 单选互斥；多选切换。单选再点已选项视为取消（允许用户改主意） */
private fun toggleSelection(question: QuestionItem, current: Set<String>, label: String): Set<String> =
    if (question.multiSelect) {
        if (label in current) current - label else current + label
    } else {
        if (current == setOf(label)) emptySet() else setOf(label)
    }
