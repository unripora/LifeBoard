package com.lifeboard.shared.plugin.js

import com.lifeboard.plugin.api.ButtonNode
import com.lifeboard.plugin.api.FeedNode
import com.lifeboard.plugin.api.TabsNode
import com.lifeboard.shared.bridge.PluginNodeJson
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull

private fun JsonObject.string(key: String): String = this[key]!!.jsonPrimitive.content

/**
 * `feed` / `tabs` 节点与 `launchRoute` 的解析和编码。
 *
 * Android 走 Kotlin 解析与序列化路径；漏掉这些类型会在详情页显示
 * 「此端暂不支持：feed / tabs」，与桌面端表现分叉。
 */
class FeedAndTabsNodeTest {

    private fun root(json: String) = JsUiNodeParser.parse(json).root.let {
        assertNotNull(it, "根节点不应为 null：$json")
        it
    }

    @Test
    fun `parses feed items with launch route and timestamp`() {
        val node = root(
            """{"type":"feed","emptyHint":"暂无话题","feedItems":[
                {"id":"1","title":"标题","subtitle":"作者 · 3 回复","timestamp":1765000000000,
                 "thumbnailUri":"https://example.com/a.png","actionId":"open","payload":"42","launchRoute":"/t/1"}
            ]}""",
        ) as FeedNode
        assertEquals("暂无话题", node.emptyHint)
        assertEquals(1, node.feedItems.size)
        val item = node.feedItems.first()
        assertEquals("1", item.id)
        assertEquals("标题", item.title)
        assertEquals("作者 · 3 回复", item.subtitle)
        assertEquals(1765000000000L, item.timestamp)
        assertEquals("https://example.com/a.png", item.thumbnailUri)
        assertEquals("open", item.actionId)
        assertEquals("42", item.payload)
        assertEquals("/t/1", item.launchRoute)
    }

    @Test
    fun `parses tabs children and encodes them for web`() {
        val node = root(
            """{"type":"tabs","children":[
                {"type":"column","title":"最新","card":false,"children":[{"type":"feed","feedItems":[]}]},
                {"type":"column","title":"热门","card":false,"children":[]}
            ]}""",
        ) as TabsNode
        assertEquals(2, node.children.size)

        val json = PluginNodeJson.encode(node)!!.jsonObject
        assertEquals("tabs", json.string("type"))
        assertEquals(2, json["children"]!!.jsonArray.size)
        val first = json["children"]!!.jsonArray[0].jsonObject
        assertEquals("column", first.string("type"))
        assertEquals("最新", first.string("title"))
        assertEquals("feed", first["children"]!!.jsonArray[0].jsonObject.string("type"))
    }

    @Test
    fun `feed encoding preserves item fields for frontend`() {
        val node = root(
            """{"type":"feed","actionId":"default","emptyHint":"空","feedItems":[
                {"title":"一条","launchRoute":"/t/9","payload":"p"}
            ]}""",
        ) as FeedNode
        val json = PluginNodeJson.encode(node)!!.jsonObject
        assertEquals("feed", json.string("type"))
        assertEquals("default", json.string("actionId"))
        assertEquals("空", json.string("emptyHint"))
        val item = json["feedItems"]!!.jsonArray[0].jsonObject
        assertEquals("一条", item.string("title"))
        assertEquals("/t/9", item.string("launchRoute"))
        assertEquals("p", item.string("payload"))
    }

    @Test
    fun `button keeps launch route`() {
        val node = root(
            """{"type":"button","label":"打开","launch":"surface","launchRoute":"/t/3"}""",
        ) as ButtonNode
        assertEquals("surface", node.launch)
        assertEquals("/t/3", node.launchRoute)
        val json = PluginNodeJson.encode(node)!!.jsonObject
        assertEquals("/t/3", json.string("launchRoute"))
    }
}
