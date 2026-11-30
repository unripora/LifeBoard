package com.lifeboard.shared.bridge

import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.serialization.json.JsonElement

/** 一条宿主推送 */
data class BridgeEvent(val event: String, val payload: JsonElement?)

/**
 * 宿主 → 前端的单向事件总线（M1）。
 *
 * ## 为什么用 SharedFlow 而不是 Channel
 *
 * 同一份事件可能被多个订阅者消费（例如「插件变化」会同时触发列表页与
 * 面板页刷新），Channel 是点对点的，会互相抢消息。
 *
 * 用 `extraBufferCapacity` 而不是 `replay`：事件表示「现在发生了什么」，
 * 新订阅者不需要补收历史；补收反而会让刚打开的页面收到一堆过期刷新。
 *
 * ## 没有订阅者时事件直接丢弃
 *
 * 这是期望行为：界面没打开时没人需要知道「插件变了」，
 * 页面重新打开时会主动拉一次最新快照。
 */
class BridgeEventBus {

    private val _events = MutableSharedFlow<BridgeEvent>(extraBufferCapacity = 64)
    val events: SharedFlow<BridgeEvent> = _events.asSharedFlow()

    /** 非挂起发送：壳层多数在同步回调里，不能为了发事件阻塞 */
    fun emit(event: String, payload: JsonElement? = null) {
        _events.tryEmit(BridgeEvent(event, payload))
    }
}
