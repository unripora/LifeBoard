package com.lifeboard.app.media

/** 白名单校验期间让后发的播放状态动作优先；仅在控制器主线程使用。 */
internal class MediaOperationGate {
    private var generation = 0L

    fun begin(method: String): Long {
        if (method in INVALIDATING_METHODS) invalidate()
        return generation
    }

    fun invalidate() {
        generation++
    }

    fun isCurrent(operation: Long): Boolean = operation == generation

    private companion object {
        val INVALIDATING_METHODS = setOf(
            "media.native.play", "media.native.pause", "media.native.resume", "media.native.stop",
        )
    }
}
