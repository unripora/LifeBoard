package com.lifeboard.server.notice

import android.content.Context
import com.lifeboard.server.db.DatabaseProviders
import com.lifeboard.shared.repository.model.CaptureRuleRecord
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/**
 * 通知两条通道（通知监听、hook 接收端）共用的采集规则缓存。
 *
 * 为什么需要它：这两条通道会对**每一条**系统通知做处理，而绝大多数应用
 * 并没有配采集规则。每次通知都查一遍数据库，等于每条通知一次 IO 加进程内调度；
 * 应用常驻后台时，这是实打实的耗电，而且没有任何产出。
 *
 * 规则只在用户改动时变化，缓存住即可；改动时调用 [invalidate]，
 * 下一次访问惰性重建。冷启动只为一条广播拉起进程时，也最多查一次库。
 */
object CaptureRuleCache {

    @Volatile
    private var rulesByPackage: Map<String, List<CaptureRuleRecord>>? = null

    private val loadLock = Mutex()

    /** 取某个包的规则；没有配置时返回空列表（调用方据此直接跳过） */
    suspend fun rules(context: Context, pkg: String): List<CaptureRuleRecord> {
        val map = rulesByPackage ?: load(context)
        return map[pkg].orEmpty()
    }

    private suspend fun load(context: Context): Map<String, List<CaptureRuleRecord>> = loadLock.withLock {
        rulesByPackage?.let { return it }
        runCatching {
            DatabaseProviders.ruleStore(context.applicationContext)
                .getEnabledRules()
                .groupBy { it.packageName }
        }.fold(
            onSuccess = { loaded ->
                rulesByPackage = loaded
                loaded
            },
            // 查库失败不写缓存：下一次通知再试，避免一次瞬时错误把规则永久当成空
            onFailure = { emptyMap() },
        )
    }

    /** 规则改动后作废缓存，由下一次访问重建 */
    fun invalidate() {
        rulesByPackage = null
    }
}
