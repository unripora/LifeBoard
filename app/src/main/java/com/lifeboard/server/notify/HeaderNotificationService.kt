package com.lifeboard.server.notify

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import com.lifeboard.server.platform.AndroidPlatformDependencies
import com.lifeboard.server.platform.AndroidSettingsStore
import com.lifeboard.shared.log.AppLogger
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * Android 常驻状态通知。
 *
 * Android 不做顶栏，插件顶栏卡片改由这里展示：
 * - 前台服务提升进程优先级，配合无障碍采集；
 * - 通知展示已信任插件的 `headerUi()` 摘要；
 * - 没有卡片时显示「LifeBoard 运行中」。
 *
 * ## 刷新时机（重要，直接关系到耗电）
 *
 * **只在应用进入前台、退出前台、外部采集命中（读屏/通知）和用户点「刷新」时**
 * 调用插件取摘要，不再做后台轮询（采集命中走 [refreshIfRunning]，30 秒节流）。每轮摘要都会拉起按需插件的 JS 运行时，插件里通常还有
 * 网络请求；放在后台按分钟轮询，等于让常驻服务不停地做「同步」，
 * 是待机耗电的主要来源。系统重启服务时只显示上次缓存的内容，不执行插件。
 *
 * 通知渠道用 `IMPORTANCE_LOW`，常驻、静音、无角标；用户可在设置里关闭。
 */
class HeaderNotificationService : Service() {

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val deps by lazy { AndroidPlatformDependencies.forProcess(applicationContext) }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        runningService = this
        ensureChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                AppLogger.info("常驻通知：用户关闭")
                stopForeground(STOP_FOREGROUND_REMOVE)
                stopSelf()
                return START_NOT_STICKY
            }
        }

        if (!isEnabled(this)) {
            AppLogger.info("常驻通知：设置已关闭，停止服务")
            stopForeground(STOP_FOREGROUND_REMOVE)
            stopSelf()
            return START_NOT_STICKY
        }

        // 先显示上次缓存的内容，保证 startForeground 立刻有通知；
        // 缓存为空时退化为「LifeBoard 运行中」，不在这里执行插件
        startForeground(NOTIFICATION_ID, buildNotification(cachedLines()))

        // 只有明确的刷新请求才执行插件摘要。系统重启服务（intent 为 null）时
        // 只展示缓存，不做任何后台同步。
        if (intent?.action == ACTION_REFRESH) {
            scope.launch { refreshCards() }
        }
        return START_STICKY
    }

    override fun onDestroy() {
        runningService = null
        scope.cancel()
        super.onDestroy()
    }

    private suspend fun refreshCards() {
        if (!isEnabled(this)) {
            withContext(Dispatchers.Main) {
                stopForeground(STOP_FOREGROUND_REMOVE)
                stopSelf()
            }
            return
        }
        val lines = runCatching { collectLines() }
            .onFailure { AppLogger.warn("常驻通知：读取插件卡片失败：${it.message}") }
            .getOrDefault(emptyList())
        saveLines(lines)
        withContext(Dispatchers.Main) {
            val manager = getSystemService(NotificationManager::class.java) ?: return@withContext
            manager.notify(NOTIFICATION_ID, buildNotification(lines))
        }
    }

    /** 上次渲染出的摘要行；服务被系统重启时直接复用，不执行插件 */
    private fun cachedLines(): List<String> {
        val raw = getSharedPreferences(CACHE_FILE, MODE_PRIVATE).getString(CACHE_KEY, null)
            ?: return emptyList()
        return raw.split(LINE_SEPARATOR).filter { it.isNotBlank() }
    }

    private fun saveLines(lines: List<String>) {
        getSharedPreferences(CACHE_FILE, MODE_PRIVATE).edit()
            .putString(CACHE_KEY, lines.joinToString(LINE_SEPARATOR))
            .apply()
    }

    private suspend fun collectLines(): List<String> {
        val installed = deps.plugins.refresh().filter { it.trusted }
        val lines = mutableListOf<String>()
        for (summary in installed) {
            if (lines.size >= MAX_LINES) break
            val cards = deps.pluginInvoker.headerUi(summary.pluginId) ?: continue
            for (card in cards.take(4)) {
                if (lines.size >= MAX_LINES) break
                val caption = card.caption?.takeIf { it.isNotBlank() }?.let { " $it" }.orEmpty()
                lines += "${glyphOf(card.icon)} ${card.title} ${card.value}$caption"
            }
        }
        return lines
    }

    private fun buildNotification(lines: List<String>): Notification {
        val open = PendingIntent.getActivity(
            this,
            REQUEST_OPEN,
            Intent().apply {
                setClassName(packageName, MAIN_ACTIVITY)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val refresh = PendingIntent.getService(
            this,
            REQUEST_REFRESH,
            Intent(this, HeaderNotificationService::class.java).setAction(ACTION_REFRESH),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val body = if (lines.isEmpty()) "LifeBoard 运行中" else lines.first()
        val builder = NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(com.lifeboard.app.R.drawable.ic_notify_remind)
            .setContentTitle("LifeBoard")
            .setContentText(body)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setOngoing(true)
            .setAutoCancel(false)
            .setSilent(true)
            .setShowWhen(false)
            .setContentIntent(open)
            .addAction(0, "刷新", refresh)
        if (lines.size > 1) {
            builder.setStyle(NotificationCompat.BigTextStyle().bigText(lines.joinToString("\n")))
        }
        return builder.build()
    }

    private fun ensureChannel() {
        val manager = getSystemService(NotificationManager::class.java) ?: return
        val channel = NotificationChannel(
            CHANNEL_ID,
            "LifeBoard 状态",
            NotificationManager.IMPORTANCE_LOW,
        ).apply {
            description = "显示插件状态卡片，并保持后台采集进程"
            setShowBadge(false)
        }
        manager.createNotificationChannel(channel)
    }

    private fun glyphOf(icon: String): String = when (icon) {
        "book" -> "📚"
        "weather" -> "☀"
        "steps" -> "👟"
        "heart" -> "♥"
        "sleep" -> "☾"
        "calendar" -> "▦"
        "chart" -> "▥"
        "star" -> "★"
        "clock" -> "◷"
        "check" -> "✓"
        "plus" -> "＋"
        // Tabler 扩充图标的通知近似字形
        "heart-rate-monitor" -> "❤"
        "activity" -> "⚡"
        "walk" -> "🚶"
        "run" -> "🏃"
        "bike" -> "🚲"
        "swimming" -> "🏊"
        "bed" -> "🛏"
        "moon" -> "☾"
        "sun" -> "☀"
        "pill" -> "💊"
        "thermometer" -> "🌡"
        "droplet" -> "💧"
        "cloud" -> "☁"
        "cloud-rain" -> "🌧"
        "umbrella" -> "☂"
        "coffee" -> "☕"
        "apple" -> "🍎"
        "leaf" -> "🍃"
        "calendar-event" -> "📅"
        "alarm" -> "⏰"
        "hourglass" -> "⏳"
        "target" -> "🎯"
        "flag" -> "⚑"
        "bookmark" -> "🔖"
        "sparkles" -> "✨"
        "music" -> "🎵"
        "headphones" -> "🎧"
        "camera" -> "📷"
        "video" -> "🎬"
        "movie" -> "🎬"
        "file" -> "📄"
        "folder" -> "📁"
        "download" -> "⬇"
        "upload" -> "⬆"
        "database" -> "🗄"
        "chart-bar" -> "▥"
        "chart-line" -> "📈"
        "chart-pie" -> "◔"
        "receipt" -> "🧾"
        "home" -> "⌂"
        "map-pin" -> "📍"
        "compass" -> "🧭"
        "settings" -> "⚙"
        "search" -> "🔍"
        "filter" -> "⛃"
        "refresh" -> "↻"
        "lock" -> "🔒"
        "eye" -> "👁"
        "link" -> "🔗"
        "share" -> "↗"
        "trash" -> "🗑"
        "device-mobile" -> "📱"
        "device-desktop" -> "🖥"
        "wifi" -> "📶"
        "battery" -> "🔋"
        "server" -> "🖧"
        "user" -> "👤"
        "users" -> "👥"
        "message" -> "💬"
        "mail" -> "✉"
        "phone" -> "☎"
        "send" -> "➤"
        "mood-smile" -> "☺"
        else -> "•"
    }

    companion object {
        private const val CHANNEL_ID = "lifeboard_status"
        private const val NOTIFICATION_ID = 2101
        private const val REQUEST_OPEN = 2102
        private const val REQUEST_REFRESH = 2103
        private const val MAIN_ACTIVITY = "com.lifeboard.app.WebShellActivity"
        private const val MAX_LINES = 4

        /** 上次摘要的本地缓存：服务重启时直接展示，不执行插件 */
        private const val CACHE_FILE = "lifeboard_header_cache"
        private const val CACHE_KEY = "lines"

        /**
         * 摘要行分隔符。用控制字符而不是 `\n`：
         * 插件文案里可能本来就有换行，用换行当分隔符会把一行拆成两行。
         */
        private const val LINE_SEPARATOR = "\u0001"

        /** 采集注入触发的刷新节流窗口 */
        private const val INJECTION_REFRESH_THROTTLE_MS = 30_000L

        const val SETTING_KEY = "android.header_notification.enabled"
        const val ACTION_REFRESH = "com.lifeboard.action.REFRESH_HEADER_NOTIFICATION"
        const val ACTION_STOP = "com.lifeboard.action.STOP_HEADER_NOTIFICATION"

        fun isEnabled(context: Context): Boolean {
            val settings = AndroidSettingsStore(context.applicationContext)
            return settings.getString(SETTING_KEY, "true") == "true"
        }

        /** 由 Activity 在前台时调用；后台调用可能被系统拒绝。 */
        fun start(context: Context): Boolean {
            if (!isEnabled(context)) return false
            val intent = Intent(context, HeaderNotificationService::class.java)
            return runCatching { ContextCompat.startForegroundService(context, intent) }
                .onFailure { AppLogger.error("常驻通知：启动失败", it) }
                .isSuccess
        }

        /** 进程内已存活的实例；[refreshIfRunning] 直接用它刷新，避免后台启动前台服务 */
        @Volatile
        private var runningService: HeaderNotificationService? = null

        @Volatile
        private var lastInjectionRefreshAt = 0L

        /**
         * 外部注入（读屏/通知命中）后刷新摘要。
         *
         * 只在服务已存活时直接复用，不调用 startForegroundService——
         * 采集发生时应用通常处于后台，后台启动前台服务会被系统拒绝。
         * 带 30 秒节流：一次注入可能触发多条规则/文本命中，不需要每条都重跑插件。
         */
        fun refreshIfRunning() {
            val service = runningService ?: return
            val now = System.currentTimeMillis()
            if (now - lastInjectionRefreshAt < INJECTION_REFRESH_THROTTLE_MS) return
            lastInjectionRefreshAt = now
            service.scope.launch { service.refreshCards() }
        }

        /** 应用进入/退出前台时各刷新一次；服务未启动时会顺带启动。 */
        fun refresh(context: Context) {
            if (!isEnabled(context)) {
                stop(context)
                return
            }
            val intent = Intent(context, HeaderNotificationService::class.java).apply {
                action = ACTION_REFRESH
            }
            runCatching { ContextCompat.startForegroundService(context, intent) }
                .onFailure { AppLogger.error("常驻通知：刷新失败", it) }
        }

        fun stop(context: Context) {
            runCatching { context.stopService(Intent(context, HeaderNotificationService::class.java)) }
                .onFailure { AppLogger.error("常驻通知：停止失败", it) }
        }
    }
}
