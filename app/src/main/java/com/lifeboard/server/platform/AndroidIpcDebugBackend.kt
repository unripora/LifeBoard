package com.lifeboard.server.platform

import android.content.Context
import com.lifeboard.server.ipc.IpcDebugOps
import com.lifeboard.server.ipc.MetricWriter
import com.lifeboard.shared.platform.IpcDebugBackend
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/**
 * [IpcDebugBackend] 的 Android 实现（1.2）。
 *
 * 全部委托 [IpcDebugOps]，自己只负责切到 IO 线程：自检动作会读写 ContentProvider
 * 与文件队列，不能落在主线程。
 */
class AndroidIpcDebugBackend(context: Context) : IpcDebugBackend {

    private val appContext = context.applicationContext

    override val available: Boolean = true

    override suspend fun status(): List<String> = withContext(Dispatchers.IO) {
        IpcDebugOps.status(appContext)
    }

    override suspend fun writeAndRead() {
        withContext(Dispatchers.IO) { IpcDebugOps.writeViaProvider(appContext) }
    }

    override suspend fun queueAndFlush() {
        withContext(Dispatchers.IO) {
            IpcDebugOps.queueFallback(appContext)
            MetricWriter.flush(appContext)
        }
    }
}
