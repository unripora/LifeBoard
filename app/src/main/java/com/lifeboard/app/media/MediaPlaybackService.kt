package com.lifeboard.app.media

import android.content.Intent
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.session.MediaSession
import androidx.media3.session.MediaSessionService

/**
 * 系统级后台音频的前台服务（Media3）。
 *
 * ## 为什么播放真源放在原生侧
 *
 * WebView 里的 `<audio>` 只能保证「应用内折叠后继续播」：Activity 进入后台被系统回收、
 * 进程被低内存清理时音频必然中断，锁屏/通知栏/蓝牙也无法控制。这里用 ExoPlayer
 * 作为真源，Web 只做 UI 与状态镜像。
 *
 * ## 由 Media3 统一处理的三件事
 *
 * - **音频焦点**：`setAudioAttributes(..., true)`，来电或其它 App 播放时自动暂停，
 *   焦点回来后按原状态恢复，不需要自己写 `AudioFocusRequest`。
 * - **设备变化**：`setHandleAudioBecomingNoisy(true)`，耳机拔出/蓝牙断开立即暂停，
 *   不会自动切成外放。
 * - **媒体通知与会话**：`MediaSessionService` 负责前台服务、媒体通知与
 *   锁屏/蓝牙/手表按键，服务只在有媒体会话时存在。
 */
class MediaPlaybackService : MediaSessionService() {

    private var session: MediaSession? = null
    private var player: ExoPlayer? = null

    override fun onCreate() {
        super.onCreate()
        val audioAttributes = AudioAttributes.Builder()
            .setUsage(C.USAGE_MEDIA)
            .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
            .build()
        val exo = ExoPlayer.Builder(this).build().apply {
            setAudioAttributes(audioAttributes, true)
            setHandleAudioBecomingNoisy(true)
        }
        player = exo
        session = MediaSession.Builder(this, exo).build()
    }

    override fun onGetSession(controllerInfo: MediaSession.ControllerInfo): MediaSession? = session

    /**
     * 用户从最近任务里划掉应用：没在播就立即退出服务。
     *
     * 正在播放时保留会话（这是「后台播放」的核心场景）；停止/播放结束后
     * 由 Media3 撤销前台通知，服务随会话空闲而结束。
     */
    override fun onTaskRemoved(rootIntent: Intent?) {
        val current = player
        if (current == null || !current.playWhenReady || current.mediaItemCount == 0) {
            stopSelf()
        }
    }

    override fun onDestroy() {
        player?.release()
        session?.release()
        player = null
        session = null
        super.onDestroy()
    }
}
