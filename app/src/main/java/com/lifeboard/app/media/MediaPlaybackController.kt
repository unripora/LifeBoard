package com.lifeboard.app.media

import android.content.ComponentName
import android.content.Context
import android.net.Uri
import android.os.Handler
import android.os.Looper
import androidx.core.content.ContextCompat
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.session.MediaController
import androidx.media3.session.SessionToken
import com.google.common.util.concurrent.ListenableFuture
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.longOrNull

/**
 * Web 壳与原生播放器之间的门面。
 *
 * ## 分工
 *
 * 播放真源在 [MediaPlaybackService] 里的 ExoPlayer；这里只做三件事：
 * 1. 按需建立 [MediaController] 连接（首次调用时异步建立，未连上前的动作排队）；
 * 2. 把 `media.native.*` 桥调用翻译成控制器动作；
 * 3. 把播放器状态以 `media.state` 事件推给 Web，Web 只做 UI 镜像。
 *
 * ## 为什么状态用事件而不是轮询
 *
 * ExoPlayer 的进度没有现成的毫秒级回调，但 Web 浮标只需要秒级位置。
 * 这里在播放期间每 1 秒推一次状态，暂停/结束/出错时立即推一次；
 * 暂停后不再推送，不会在后台持续唤醒。
 */
class MediaPlaybackController(
    private val context: Context,
    /**
     * 取某插件生效中的域名白名单；拿不到返回 null。
     *
     * Web 端设 `src` 前已按同一份白名单校验过，但桥本身是信任边界：
     * 页面一旦被注入，就能直接调 `media.native.play` 绕开前端校验。
     * 这里做一次同口径复核，缺失即拒绝（fail-closed）。
     */
    private val allowlistOf: suspend (pluginId: String) -> List<String>?,
    private val emit: (String, JsonElement) -> Unit,
) {

    /** 校验 allowlist 要读 manifest（IO），所以动作统一在主线程协程里串行落地。 */
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val operations = MediaOperationGate()

    private val mainHandler = Handler(Looper.getMainLooper())
    private var future: ListenableFuture<MediaController>? = null
    private var controller: MediaController? = null
    private var mediaSessionId: String? = null
    /** 控制器尚未连上时，只保留最后一次动作，避免连点累积。 */
    private var pendingAction: ((MediaController) -> Unit)? = null
    /** 连接失败时要回包，不能让桥调用一直无响应。 */
    private var pendingCallback: ((String) -> Unit)? = null

    private val ticker = object : Runnable {
        override fun run() {
            emitState()
            mainHandler.postDelayed(this, TICK_MS)
        }
    }

    private val listener = object : Player.Listener {
        override fun onEvents(player: Player, events: Player.Events) {
            emitState()
            syncTicker(player.isPlaying)
        }

        override fun onPlayerError(error: PlaybackException) {
            emitState()
            syncTicker(false)
        }
    }

    /** 首次调用时建立连接；已连接或连接中直接返回。 */
    fun ensureConnected() {
        if (future != null) return
        val token = SessionToken(
            context,
            ComponentName(context, MediaPlaybackService::class.java),
        )
        val connecting = MediaController.Builder(context, token).buildAsync()
        future = connecting
        connecting.addListener(
            {
                val connected = runCatching { connecting.get() }.getOrNull()
                if (connected == null) {
                    future = null
                    pendingAction = null
                    pendingCallback?.let { callback ->
                        callback(errorJson("MEDIA_UNSUPPORTED", "无法连接原生播放服务"))
                    }
                    pendingCallback = null
                    return@addListener
                }
                controller = connected
                connected.addListener(listener)
                pendingAction?.let { action -> runCatching { action(connected) } }
                pendingAction = null
                pendingCallback = null
                emitState()
            },
            ContextCompat.getMainExecutor(context),
        )
    }

    /** 处理 `media.native.*` 调用；返回桥要求的 JSON 信封字符串。 */
    fun handle(method: String, params: JsonObject?, callback: (String) -> Unit) {
        val operation = operations.begin(method)
        ensureConnected()
        if (method != "media.native.play") {
            dispatch(method, params, callback)
            return
        }
        // 白名单读取会挂起；任何后来改变播放状态的动作都须作废本次播放。
        scope.launch {
            val verdict = guardUrl(params)
            if (!operations.isCurrent(operation)) {
                callback(errorJson("MEDIA_CANCELLED", "播放请求已被后续操作取代"))
                return@launch
            }
            if (verdict != null) {
                callback(verdict)
                return@launch
            }
            dispatch(method, params, callback)
        }
    }

    private fun dispatch(method: String, params: JsonObject?, callback: (String) -> Unit) {
        val action: (MediaController) -> String = { connected ->
            when (method) {
                "media.native.available" -> okJson(JsonPrimitive(true))
                "media.native.play" -> {
                    play(connected, params)
                    okJson(JsonPrimitive(true))
                }
                "media.native.pause" -> {
                    connected.pause()
                    okJson(JsonPrimitive(true))
                }
                "media.native.resume" -> {
                    connected.play()
                    okJson(JsonPrimitive(true))
                }
                "media.native.stop" -> {
                    connected.stop()
                    connected.clearMediaItems()
                    okJson(JsonPrimitive(true))
                }
                "media.native.seek" -> {
                    val position = params?.get("positionMs")?.let { element ->
                        (element as? JsonPrimitive)?.longOrNull
                    }
                    if (position == null || position < 0) {
                        errorJson("MEDIA_BAD_REQUEST", "positionMs 必须是非负数")
                    } else {
                        connected.seekTo(position)
                        okJson(JsonPrimitive(true))
                    }
                }
                else -> errorJson("MEDIA_UNSUPPORTED", "未知原生媒体方法：$method")
            }
        }
        val current = controller
        if (current != null) {
            callback(action(current))
            return
        }
        // 连接还没完成时又来了新动作：旧动作直接失败回包，避免调用方无限等待
        pendingCallback?.let { callback ->
            callback(errorJson("MEDIA_BUSY", "原生播放未就绪，请重试"))
        }
        pendingAction = { connected -> callback(action(connected)) }
        pendingCallback = callback
    }

    /** Activity 销毁时断开连接；正在播放的事实由服务与会话保留。 */
    fun shutdown() {
        operations.invalidate()
        mainHandler.removeCallbacksAndMessages(null)
        scope.cancel()
        pendingAction = null
        pendingCallback = null
        controller?.removeListener(listener)
        controller = null
        future?.let { MediaController.releaseFuture(it) }
        future = null
    }

    /**
     * 原生侧的地址复核：与 Web `checkUrl`/Rust `host_allowed` 同口径。
     *
     * 放行 `data:` / `blob:`（内联内容，不出网）；远程地址只放 https 且命中白名单。
     * 返回 null 表示通过，否则返回可直接回给桥的错误信封。
     */
    private suspend fun guardUrl(params: JsonObject?): String? {
        val raw = text(params, "url") ?: return errorJson("MEDIA_BAD_REQUEST", "缺少 url")
        val uri = runCatching { Uri.parse(raw) }.getOrNull()
            ?: return errorJson("MEDIA_BAD_REQUEST", "url 不合法")
        val scheme = uri.scheme?.lowercase()
        if (scheme == "data" || scheme == "blob") return null
        if (scheme != "https") {
            return errorJson("MEDIA_UNSUPPORTED", "只支持 https / data / blob，收到 ${scheme ?: "空"}")
        }
        val host = uri.host?.lowercase()?.takeIf { it.isNotBlank() }
            ?: return errorJson("MEDIA_BAD_REQUEST", "url 缺少主机名")
        val pluginId = text(params, "pluginId")
            ?: return errorJson("MEDIA_FORBIDDEN", "缺少 pluginId，拒绝远程媒体")
        val allow = runCatching { allowlistOf(pluginId) }.getOrNull()
            ?: return errorJson("MEDIA_FORBIDDEN", "插件未安装或白名单不可读")
        if (allow.isEmpty()) {
            return errorJson("MEDIA_FORBIDDEN", "插件未声明 httpAllowlist，拒绝全部远程媒体")
        }
        if (!hostAllowed(host, allow)) {
            return errorJson("MEDIA_FORBIDDEN", "域名不在白名单：$host")
        }
        return null
    }

    /** `*.` 前缀按后缀匹配，其余精确匹配；与 Rust `host_allowed`、Web `hostAllowed` 一致 */
    private fun hostAllowed(host: String, entries: List<String>): Boolean =
        entries.any { entry ->
            val rule = entry.trim().lowercase()
            if (rule.isEmpty()) false
            else if (rule.startsWith("*.")) host.endsWith(".${rule.substring(2)}")
            else host == rule
        }

    private fun play(connected: MediaController, params: JsonObject?) {
        val url = text(params, "url") ?: return
        mediaSessionId = text(params, "sessionId")
        val metadata = MediaMetadata.Builder()
            .setTitle(text(params, "title"))
            .setArtist(text(params, "artist"))
            .setArtworkUri(text(params, "artworkUrl")?.let(Uri::parse))
            .build()
        connected.setMediaItem(MediaItem.Builder().setUri(url).setMediaMetadata(metadata).build())
        connected.prepare()
        val startAt = params?.get("startAtMs")?.let { (it as? JsonPrimitive)?.longOrNull } ?: 0
        if (startAt > 0) connected.seekTo(startAt)
        val autoplay = params?.get("autoplay")?.let { (it as? JsonPrimitive)?.booleanOrNull } ?: true
        connected.playWhenReady = autoplay
    }

    private fun emitState() {
        val current = controller ?: return
        emit("media.state", stateOf(current))
        syncTicker(current.isPlaying)
    }

    private fun stateOf(current: MediaController): JsonObject = buildJsonObject {
        val error = current.playerError
        val status = when {
            error != null -> "error"
            current.playbackState == Player.STATE_BUFFERING -> "loading"
            current.playbackState == Player.STATE_ENDED -> "ended"
            current.playbackState == Player.STATE_IDLE ->
                if (current.mediaItemCount == 0) "idle" else "loading"
            current.isPlaying -> "playing"
            else -> "paused"
        }
        put("sessionId", JsonPrimitive(mediaSessionId))
        put("status", JsonPrimitive(status))
        put("positionMs", JsonPrimitive(current.currentPosition.coerceAtLeast(0)))
        put(
            "durationMs",
            JsonPrimitive(current.duration.takeIf { it > 0 && it != Long.MIN_VALUE }),
        )
        put("title", JsonPrimitive(current.mediaMetadata.title?.toString()))
        put("artist", JsonPrimitive(current.mediaMetadata.artist?.toString()))
        put("artworkUrl", JsonPrimitive(current.mediaMetadata.artworkUri?.toString()))
        put("error", JsonPrimitive(error?.message))
    }

    private fun syncTicker(playing: Boolean) {
        mainHandler.removeCallbacks(ticker)
        if (playing) mainHandler.postDelayed(ticker, TICK_MS)
    }

    private fun text(params: JsonObject?, key: String): String? =
        (params?.get(key) as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotBlank() }

    private fun okJson(result: JsonElement): String =
        buildJsonObject {
            put("ok", JsonPrimitive(true))
            put("result", result)
        }.toString()

    private fun errorJson(code: String, message: String): String =
        buildJsonObject {
            put("ok", JsonPrimitive(false))
            put(
                "error",
                buildJsonObject {
                    put("code", JsonPrimitive(code))
                    put("message", JsonPrimitive(message))
                },
            )
        }.toString()

    private companion object {
        const val TICK_MS = 1_000L
    }
}
