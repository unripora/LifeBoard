package com.lifeboard.shared.repository.sqldelight

import com.lifeboard.shared.db.LifeBoardDb
import com.lifeboard.shared.db.PluginPackageQueries
import com.lifeboard.shared.plugin.PluginIdentity
import com.lifeboard.shared.plugin.fs.PluginStorePaths
import java.io.File
import com.lifeboard.shared.plugin.PluginPackageTrustProvider
import com.lifeboard.shared.plugin.TrustVerdict

/**
 * 插件包元数据与版本状态机的 SQLDelight 仓储（schema v26）。
 *
 * 与 Rust `lifeboard_core::db::plugin_package` 同语义：
 * - `trust_pending` 才推进 `highestVersionCode` 与 active 指针；
 * - `mark_pending` 保持当前 active 继续运行；
 * - `revoke_trust` 清空 active 但保留版本记录与防降级基线。
 */
class SqldelightPluginPackageStore(private val db: LifeBoardDb) : PluginPackageTrustProvider {

    private val q: PluginPackageQueries = db.pluginPackageQueries

    data class PackageRecord(
        val pluginId: String,
        val activeHash: String?,
        val pendingHash: String?,
        val enabled: Boolean,
        val trustState: String,
        val highestVersionCode: Long,
        val installedAt: Long,
        val trustedAt: Long?,
        val updatedAt: Long,
    )

    data class VersionRecord(
        val pluginId: String,
        val blobHash: String,
        val contentHash: String,
        val manifestDigest: String,
        val versionName: String,
        val versionCode: Long,
        val manifestJson: String,
        val logoDataUri: String = "",
        val manifestParserVersion: Long,
        val sizeBytes: Long,
        val installedAt: Long,
        val trustedAt: Long?,
        val revokedAt: Long?,
    )

    fun listPackages(): List<PackageRecord> =
        q.selectPluginPackages().executeAsList().map { it.toRecord() }

    fun getPackage(pluginId: String): PackageRecord? =
        q.selectPluginPackage(pluginId).executeAsOneOrNull()?.toRecord()

    fun listVersions(pluginId: String): List<VersionRecord> =
        q.selectPluginVersions(pluginId).executeAsList().map { it.toRecord() }

    fun getVersion(pluginId: String, blobHash: String): VersionRecord? =
        q.selectPluginVersion(pluginId, blobHash).executeAsOneOrNull()?.toRecord()

    fun upsertPackage(record: PackageRecord) {
        q.upsertPluginPackage(
            record.pluginId,
            record.activeHash,
            record.pendingHash,
            if (record.enabled) 1L else 0L,
            record.trustState,
            record.highestVersionCode,
            record.installedAt,
            record.trustedAt,
            record.updatedAt,
        )
    }

    fun upsertVersion(record: VersionRecord) {
        q.upsertPluginVersion(
            record.pluginId,
            record.blobHash,
            record.contentHash,
            record.manifestDigest,
            record.versionName,
            record.versionCode,
            record.manifestJson,
            record.logoDataUri,
            record.manifestParserVersion,
            record.sizeBytes,
            record.installedAt,
            record.trustedAt,
            record.revokedAt,
        )
    }

    /** 写入待确认版本；保持现有 active 与防降级基线不变。 */
    fun markPending(version: VersionRecord, now: Long = System.currentTimeMillis()): PackageRecord {
        var result: PackageRecord? = null
        db.transaction {
            upsertVersion(version.copy(trustedAt = null, revokedAt = null))
            val existing = getPackage(version.pluginId)
            val next = if (existing == null) {
                PackageRecord(
                    pluginId = version.pluginId,
                    activeHash = null,
                    pendingHash = version.blobHash,
                    enabled = true,
                    trustState = TRUST_NONE,
                    highestVersionCode = 0L,
                    installedAt = now,
                    trustedAt = null,
                    updatedAt = now,
                )
            } else {
                existing.copy(pendingHash = version.blobHash, updatedAt = now)
            }
            upsertPackage(next)
            result = next
        }
        return result!!
    }

    /** 用户确认信任：切 active、清 pending、推进防降级基线。版本不存在返回 null。 */
    fun trustPending(
        pluginId: String,
        blobHash: String,
        now: Long = System.currentTimeMillis(),
    ): PackageRecord? {
        val version = getVersion(pluginId, blobHash) ?: return null
        var result: PackageRecord? = null
        db.transaction {
            val existing = getPackage(pluginId)
            val next = PackageRecord(
                pluginId = pluginId,
                activeHash = blobHash,
                pendingHash = null,
                enabled = true,
                trustState = TRUST_TRUSTED,
                highestVersionCode = maxOf(existing?.highestVersionCode ?: 0L, version.versionCode),
                installedAt = existing?.installedAt ?: now,
                trustedAt = now,
                updatedAt = now,
            )
            upsertVersion(version.copy(trustedAt = now, revokedAt = null))
            upsertPackage(next)
            result = next
        }
        return result
    }

    /** 撤销信任：清空 active，保留版本记录与 highestVersionCode。 */
    fun revokeTrust(pluginId: String, now: Long = System.currentTimeMillis()) {
        db.transaction {
            val existing = getPackage(pluginId) ?: return@transaction
            existing.activeHash?.let { active ->
                getVersion(pluginId, active)?.let { version ->
                    upsertVersion(version.copy(revokedAt = now))
                }
            }
            upsertPackage(existing.copy(activeHash = null, trustState = TRUST_UNTRUSTED, updatedAt = now))
        }
    }

    fun deletePlugin(pluginId: String) {
        db.transaction {
            q.deletePluginVersions(pluginId)
            q.deletePluginPackage(pluginId)
        }
    }

    fun deleteVersion(pluginId: String, blobHash: String) {
        q.deletePluginVersion(pluginId, blobHash)
    }

    data class MaintenanceReport(
        val broken: Int = 0,
        val pendingCleared: Int = 0,
        val versionsPruned: Int = 0,
        val blobsRemoved: Int = 0,
    )

    /**
     * Phase 2 启动对账与轻量 GC（不打开 ZIP）：
     * - active blob 缺失/尺寸不符 → trustState=broken；
     * - pending blob 缺失/尺寸不符 → 清 pending 指针；
     * - 每个插件保留 active/pending + 最近 2 个历史版本，其余裁剪；
     * - 删除 packages 目录中未被任何版本行引用的 blob，并清理 staging `.part`。
     */
    fun reconcileAndGc(baseDir: File): MaintenanceReport {
        var broken = 0
        var pendingCleared = 0
        var pruned = 0
        var removed = 0
        val now = System.currentTimeMillis()

        for (pkg in listPackages()) {
            var current = pkg
            val activeVersion = current.activeHash?.let { getVersion(current.pluginId, it) }
            if (current.activeHash != null) {
                val activeFile = current.activeHash?.let { hash ->
                    runCatching { PluginStorePaths.packagePath(baseDir, hash) }.getOrNull()
                }
                val missing = activeFile == null || !activeFile.isFile ||
                    (activeVersion != null && activeVersion.sizeBytes > 0L &&
                        activeFile.length() != activeVersion.sizeBytes)
                if (activeVersion == null || missing) {
                    current = current.copy(trustState = TRUST_BROKEN, updatedAt = now)
                    upsertPackage(current)
                    broken++
                }
            }
            if (current.pendingHash != null) {
                val pendingVersion = getVersion(current.pluginId, current.pendingHash!!)
                val pendingFile = runCatching {
                    PluginStorePaths.packagePath(baseDir, current.pendingHash!!)
                }.getOrNull()
                val missing = pendingVersion == null || pendingFile == null || !pendingFile.isFile ||
                    (pendingVersion.sizeBytes > 0L && pendingFile.length() != pendingVersion.sizeBytes)
                if (missing) {
                    current = current.copy(pendingHash = null, updatedAt = now)
                    upsertPackage(current)
                    pendingCleared++
                }
            }

            val versions = listVersions(current.pluginId)
            val keep = mutableSetOf<String>()
            current.activeHash?.let { keep += it }
            current.pendingHash?.let { keep += it }
            versions.filter { it.blobHash !in keep }.take(2).forEach { keep += it.blobHash }
            versions.filter { it.blobHash !in keep }.forEach {
                deleteVersion(current.pluginId, it.blobHash)
                pruned++
            }
        }

        val referenced = listPackages().flatMap { listVersions(it.pluginId) }
            .map { it.blobHash }
            .toSet()
        val packagesDir = runCatching { PluginStorePaths.packagesDir(baseDir) }.getOrNull()
        packagesDir?.listFiles()?.forEach { file ->
            if (!file.isFile || !file.name.endsWith(PluginStorePaths.JS_SUFFIX)) return@forEach
            val hash = file.name.removeSuffix(PluginStorePaths.JS_SUFFIX)
            if (PluginStorePaths.isValidBlobHash(hash) && hash !in referenced) {
                if (file.delete()) removed++
            }
        }
        runCatching { PluginStorePaths.cleanupStagingParts(baseDir) }
        return MaintenanceReport(broken, pendingCleared, pruned, removed)
    }

    /**
     * 按 v26 规则判定新包能否复用当前信任：
     * 必须同时匹配 active 版本的 contentHash 与 manifestDigest，且版本不倒退；
     * 只改 manifest 也会变成 Untrusted（需要用户重新确认）。
     */
    override fun evaluateIncoming(
        pluginId: String,
        contentHash: String,
        manifestDigest: String,
        versionCode: Long,
    ): TrustVerdict {
        val normalizedHash = contentHash.trim().uppercase()
        if (normalizedHash.isEmpty()) return TrustVerdict.Unsigned
        val pendingIdentity = PluginIdentity(pluginId, setOf(normalizedHash))
        val pkg = getPackage(pluginId) ?: return TrustVerdict.Untrusted(pendingIdentity)
        if (pkg.highestVersionCode > 0L && versionCode < pkg.highestVersionCode) {
            return TrustVerdict.Rejected(
                "版本号 $versionCode 低于已安装的 ${pkg.highestVersionCode}，拒绝降级安装",
            )
        }
        if (pkg.trustState != TRUST_TRUSTED) return TrustVerdict.Untrusted(pendingIdentity)
        val active = pkg.activeHash?.let { getVersion(pluginId, it) }
            ?: return TrustVerdict.Untrusted(pendingIdentity)
        val sameContent = active.contentHash.equals(normalizedHash, ignoreCase = true)
        val sameManifest = active.manifestDigest.equals(manifestDigest.trim(), ignoreCase = true)
        return if (sameContent && sameManifest) TrustVerdict.Trusted else TrustVerdict.Untrusted(pendingIdentity)
    }

    private fun com.lifeboard.shared.db.Plugin_package.toRecord(): PackageRecord = PackageRecord(
        pluginId = pluginId,
        activeHash = activeHash,
        pendingHash = pendingHash,
        enabled = enabled != 0L,
        trustState = trustState,
        highestVersionCode = highestVersionCode,
        installedAt = installedAt,
        trustedAt = trustedAt,
        updatedAt = updatedAt,
    )

    private fun com.lifeboard.shared.db.Plugin_package_version.toRecord(): VersionRecord = VersionRecord(
        pluginId = pluginId,
        blobHash = blobHash,
        contentHash = contentHash,
        manifestDigest = manifestDigest,
        versionName = versionName,
        versionCode = versionCode,
        manifestJson = manifestJson,
        logoDataUri = logoDataUri,
        manifestParserVersion = manifestParserVersion,
        sizeBytes = sizeBytes,
        installedAt = installedAt,
        trustedAt = trustedAt,
        revokedAt = revokedAt,
    )

    companion object {
        const val TRUST_TRUSTED = "trusted"
        const val TRUST_UNTRUSTED = "untrusted"
        const val TRUST_BROKEN = "broken"
        const val TRUST_NONE = "none"
    }
}
