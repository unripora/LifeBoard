package com.lifeboard.shared.bridge

import com.lifeboard.plugin.api.Bound
import com.lifeboard.plugin.api.BindingRef
import com.lifeboard.plugin.api.ButtonNode
import com.lifeboard.plugin.api.ChatMessage
import com.lifeboard.plugin.api.ChatNode
import com.lifeboard.plugin.api.ChatRole
import com.lifeboard.plugin.api.ColumnNode
import com.lifeboard.plugin.api.InputNode
import com.lifeboard.plugin.api.ListNode
import com.lifeboard.plugin.api.PickerCandidate
import com.lifeboard.plugin.api.PickerMode
import com.lifeboard.plugin.api.PickerNode
import com.lifeboard.plugin.api.QuestionItem
import com.lifeboard.plugin.api.QuestionNode
import com.lifeboard.plugin.api.QuestionOption
import com.lifeboard.plugin.api.RowNode
import com.lifeboard.plugin.api.Spacing
import com.lifeboard.plugin.api.TableColumn
import com.lifeboard.plugin.api.TableNode
import com.lifeboard.plugin.api.TextNode
import com.lifeboard.plugin.api.Tone
import com.lifeboard.plugin.api.UnsupportedNode
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * 节点树 → JSON（M5b-E）的单测。
 *
 * 断言的是「前端渲染需要的字段都在、类型对得上」，而不是逐字节比对：
 * 后者每加一个字段都要改测试，反而挡不住真正的漂移。
 */
class PluginNodeJsonTest {

    @Test
    fun `容器与文本按类型展开且保留层级`() {
        val root = ColumnNode(
            title = "概览",
            spacing = Spacing.COMPACT,
            children = listOf(
                TextNode(title = "标题", body = Bound.Static("正文"), emphasis = com.lifeboard.plugin.api.Emphasis.HEADING),
                RowNode(children = listOf(ButtonNode(label = "同步", actionId = "sync", primary = true))),
            ),
        )

        val json = PluginNodeJson.encode(root)!!.jsonObject

        assertEquals("column", json.string("type"))
        assertEquals("概览", json.string("title"))
        assertEquals("COMPACT", json.string("spacing"))
        assertEquals(true, json["card"]!!.jsonPrimitive.content.toBoolean())

        val children = json["children"]!!.jsonArray
        assertEquals(2, children.size)
        val text = children[0].jsonObject
        assertEquals("text", text.string("type"))
        assertEquals("正文", text.string("body"))
        assertEquals("HEADING", text.string("emphasis"))
        assertEquals(false, text["bound"]!!.jsonPrimitive.content.toBoolean())

        val button = children[1].jsonObject["children"]!!.jsonArray[0].jsonObject
        assertEquals("button", button.string("type"))
        assertEquals("sync", button.string("actionId"))
        assertEquals(true, button["locked"]!!.jsonPrimitive.content.toBoolean())
    }

    @Test
    fun `绑定字段标记 bound 并留空`() {
        val json = TextNode(body = Bound.Ref("session:main:status")).let {
            PluginNodeJson.encode(it)!!.jsonObject
        }

        assertEquals("", json.string("body"))
        assertEquals(true, json["bound"]!!.jsonPrimitive.content.toBoolean())
    }

    @Test
    fun `未知节点降级为说明块`() {
        val json = PluginNodeJson.encode(UnsupportedNode(type = "chat"))!!.jsonObject

        assertEquals("unsupported", json.string("type"))
        assertTrue(json.string("label").contains("chat"))
    }

    @Test
    fun `列表与表格保留条目结构`() {
        val list = ListNode(
            items = Bound.Static(
                listOf(
                    listOf(TextNode(body = Bound.Static("第一项"))),
                    listOf(TextNode(body = Bound.Static("第二项"))),
                ),
            ),
            itemActionId = "pick",
            itemPayloads = listOf("a", "b"),
        )
        val listJson = PluginNodeJson.encode(list)!!.jsonObject
        assertEquals("list", listJson.string("type"))
        assertEquals(2, listJson["items"]!!.jsonArray.size)
        assertEquals("pick", listJson.string("itemActionId"))
        assertEquals(2, listJson["itemPayloads"]!!.jsonArray.size)

        val table = TableNode(
            columns = listOf(TableColumn(title = "名称"), TableColumn(title = "值")),
            rows = listOf(listOf("步数", "8000")),
        )
        val tableJson = PluginNodeJson.encode(table)!!.jsonObject
        assertEquals(2, tableJson["columns"]!!.jsonArray.size)
        assertEquals("步数", tableJson["rows"]!!.jsonArray[0].jsonArray[0].jsonPrimitive.content)
    }

    @Test
    fun `空树返回 null 由桥层包成 root`() {
        assertNull(PluginNodeJson.encode(null))

        // 桥层协议形状：{root:null} 与 {root:{...}} 都是合法结果
        val wrapper: JsonObject = buildJsonObject { put("root", JsonNull) }
        assertTrue(wrapper["root"] is JsonNull)
    }

    @Test
    fun `对话节点编码角色与流式标记`() {
        val chat = ChatNode(
            messages = Bound.Static(
                listOf(
                    ChatMessage(role = ChatRole.USER, text = "你好", id = "m1", turnId = "t1", timeLabel = "10:00"),
                    ChatMessage(role = ChatRole.ASSISTANT, text = "在", id = "m2", pending = true, detail = "tool"),
                ),
            ),
            selfName = "我",
            peerName = "助手",
            maxHeightDp = 200,
        )
        val json = PluginNodeJson.encode(chat)!!.jsonObject
        assertEquals("chat", json.string("type"))
        assertEquals("我", json.string("selfName"))
        assertEquals("200", json.string("maxHeightDp"))
        assertEquals(false, json["bound"]!!.jsonPrimitive.content.toBoolean())
        val messages = json["messages"]!!.jsonArray
        assertEquals(2, messages.size)
        assertEquals("USER", messages[0].jsonObject.string("role"))
        assertEquals("10:00", messages[0].jsonObject.string("timeLabel"))
        assertEquals(true, messages[1].jsonObject["pending"]!!.jsonPrimitive.content.toBoolean())
        assertEquals("tool", messages[1].jsonObject.string("detail"))
    }

    @Test
    fun `清单选择器编码候选与选中态`() {
        val picker = PickerNode(
            actionId = "pick",
            title = "会话",
            mode = PickerMode.INLINE,
            multiple = true,
            selectedIds = listOf("s1"),
            candidates = Bound.Static(listOf(PickerCandidate(id = "s1", label = "工作", tone = Tone.OK))),
        )
        val json = PluginNodeJson.encode(picker)!!.jsonObject
        assertEquals("picker", json.string("type"))
        assertEquals("pick", json.string("actionId"))
        assertEquals("INLINE", json.string("mode"))
        assertEquals(1, json["selectedIds"]!!.jsonArray.size)
        assertEquals("s1", json["candidates"]!!.jsonArray[0].jsonObject.string("id"))
        assertEquals("OK", json["candidates"]!!.jsonArray[0].jsonObject.string("tone"))
    }

    @Test
    fun `问答节点编码题目与选项`() {
        val question = QuestionNode(
            callId = "call_1",
            actionId = "answer",
            questions = listOf(
                QuestionItem(
                    id = "q1",
                    question = "继续吗",
                    options = listOf(QuestionOption(label = "继续", description = "立刻")),
                ),
            ),
        )
        val json = PluginNodeJson.encode(question)!!.jsonObject
        assertEquals("question", json.string("type"))
        assertEquals("call_1", json.string("callId"))
        val item = json["questions"]!!.jsonArray[0].jsonObject
        assertEquals("q1", item.string("id"))
        assertEquals("继续", item["options"]!!.jsonArray[0].jsonObject.string("label"))
    }

    @Test
    fun `输入框编码 submitTo`() {
        val input = InputNode(
            actionId = null,
            submitTo = BindingRef(source = "session", key = "main", field = "input"),
        )
        val json = PluginNodeJson.encode(input)!!.jsonObject
        assertEquals("main", json.string("submitTo"))
    }

    private fun JsonObject.string(key: String): String =
        (this[key] as? kotlinx.serialization.json.JsonPrimitive)?.content ?: ""
}
