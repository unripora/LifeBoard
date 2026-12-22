package com.lifeboard.server.storage

import android.content.Context
import com.lifeboard.server.db.DatabaseProviders
import com.lifeboard.shared.log.AppLogger
import org.json.JSONObject
import java.io.File

/**
 * Phase 4：本地备份（`.lbbackup.zip`）暂存恢复的应用。
 *
 * 恢复在 `sync.restore.local` 中只做校验、自动备份当前、写 staging 与 marker；
 * 真正替换发生在下一次进程启动、所有数据库连接关闭之前（本对象由
 * `LifeBoardApp.onCreate` 在任何 `DatabaseProviders` 访问之前调用）。
 */
object BackupRestore {

    fun applyPending(context: Context) {
        val app = context.applicationContext
        val marker = File(app.filesDir, "restore-pending.json")
        if (!marker.isFile) return
        val target = app.getDatabasePath(DatabaseProviders.NAME)
        val parent = target.parentFile ?: return
        val rollback = File(parent, "${DatabaseProviders.NAME}.restore-rollback")
        val stagedDir = File(parent, "restore-staging")
        try {
            val json = JSONObject(marker.readText())
            val staged = File(json.optString("stagedDb"))
            val recordedTarget = File(json.optString("targetDb"))
            if (recordedTarget.canonicalPath != target.canonicalPath) {
                throw IllegalStateException("恢复目标数据库路径非法：${recordedTarget.absolutePath}")
            }
            if (!staged.isFile) {
                throw IllegalStateException("恢复暂存数据库缺失")
            }
            if (!staged.canonicalPath.startsWith(stagedDir.canonicalPath)) {
                throw IllegalStateException("恢复暂存路径非法：${staged.absolutePath}")
            }
            if (rollback.exists()) rollback.delete()
            if (target.isFile) target.copyTo(rollback, overwrite = true)
            File("${target.absolutePath}-wal").delete()
            File("${target.absolutePath}-shm").delete()
            try {
                if (target.exists() && !target.delete()) {
                    throw IllegalStateException("无法移除旧数据库文件")
                }
                if (!staged.renameTo(target)) {
                    staged.copyTo(target, overwrite = true)
                }
            } catch (error: Throwable) {
                if (rollback.isFile) {
                    target.delete()
                    rollback.copyTo(target, overwrite = true)
                }
                throw error
            }
            rollback.delete()
            marker.delete()
            stagedDir.deleteRecursively()
            val schema = json.optJSONObject("manifest")?.optInt("schema") ?: 0
            AppLogger.info("已应用本地备份恢复：schema=$schema")
        } catch (error: Throwable) {
            AppLogger.error("应用本地备份恢复失败（保留原数据库现场）", error)
        }
    }
}
