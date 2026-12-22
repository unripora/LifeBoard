package com.lifeboard.shared.db

import app.cash.sqldelight.db.QueryResult
import app.cash.sqldelight.db.SqlDriver
import java.io.File
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * M2-2.2 验收：SQLDelight 建出的库结构必须与 Room v18 基线及项目后续迁移等价。
 *
 * ## 为什么不去比 SQL 文本
 *
 * Room 的 `createSql` 里表名是 `${TABLE_NAME}` 占位、整条语句单行书写；
 * 我们的 `.sq` 是多行、带注释。文本永远对不齐，但**结构**必须一致。
 * 所以这里走运行时：把库建出来，读 `PRAGMA table_info` 与 `PRAGMA index_list`，
 * 与本文件手写的期望结构（Room v18 基线列定义 + SQLDelight 后续迁移）逐项比对。
 *
 * ## 比什么
 *
 * - 表：24 张（v18 基线 17 张 + 后续迁移新增 7 张）
 * - 索引：21 个，名字与唯一性
 * - 外键：1 个，指向 dashboard_tab.tabId 且 ON DELETE CASCADE
 *
 * 基线来自 Room v18 的列定义，并叠加当前 SQLDelight migrations 创建的表和索引；
 * 每个新增迁移都要同步更新这里的完整期望结构，防止结构漂移。
 */
class SchemaMatchesRoomV18Test {

    private val dbFile = File.createTempFile("lifeboard-v18-", ".db").apply { delete() }

    @AfterTest
    fun cleanup() {
        dbFile.delete()
    }

    private fun open(): SqlDriver = DatabaseDriverFactory(migrate = true).create(dbFile.absolutePath)

    /** 列签名 = 名称|类型|notnull|pk */
    private data class Col(val name: String, val type: String, val notNull: Boolean, val pk: Int)

    @Test
    fun 当前schema表清单完全一致() {
        val tables = open().stringColumn(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        assertEquals(
            listOf(
                "app_log", "app_setting", "app_usage", "capture_rule", "custom_source", "daily_record",
                "dashboard_card", "dashboard_tab", "metric", "metric_meta",
                "notification_log",
                "plugin_credential", "plugin_credential_hint",
                "plugin_dataset", "plugin_dataset_grant", "plugin_dataset_state",
                "plugin_instance", "plugin_metric_query", "plugin_package", "plugin_package_version",
                "plugin_raw_record",
                "raw_notification", "remote_profile", "remote_session_cache", "source_health", "streak",
                "sync_tombstone", "sync_uid", "task", "workflow_job", "workflow_run",
            ),
            tables,
            "表清单必须与 Room v18 基线及 SQLDelight migrations 18/19/20/21/22/23/25 一致",
        )
    }

    @Test
    fun 每张表的列定义与schema基线一致() {
        val driver = open()
        EXPECTED_SCHEMA_COLUMNS.forEach { (table, expected) ->
            assertEquals(expected, driver.columnsOf(table), "表 $table 的列定义与 schema 基线不一致")
        }
    }

    @Test
    fun 当前schema索引完全一致() {
        val driver = open()
        val actual = driver.stringColumn(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL ORDER BY name",
        )
        assertEquals(
            listOf(
                "index_app_log_level",
                "index_app_log_time",
                "index_capture_rule_packageName",
                "index_daily_record_date",
                "index_dashboard_card_tabId",
                "index_dashboard_card_tabId_type",
                "index_metric_date",
                "index_metric_meta_pluginId",
                "index_notification_log_createdAt",
                "index_plugin_credential_hint_pluginId",
                "index_plugin_credential_pluginId",
                "index_plugin_dataset_seq",
                "index_plugin_instance_pluginId",
                "index_plugin_metric_query_pluginId_date",
                "index_plugin_package_version_content",
                "index_plugin_package_version_manifest",
                "index_plugin_raw_record_pluginId_date",
                "index_plugin_raw_record_pluginId_date_metricKey",
                "index_raw_notification_packageName",
                "index_raw_notification_postedAt",
                "index_remote_session_cache_host",
                "index_sync_uid_kind_uid",
                "index_workflow_run_jobId",
                "index_workflow_run_startedAt",
            ),
            actual,
            "索引清单必须与 v18 schema 一致（含 metric_meta、remote_session_cache、sync_uid、plugin_instance、plugin_dataset 与 workflow_run 索引，共 22 个）",
        )
    }

    @Test
    fun 外键指向与级联行为与v18一致() {
        val driver = open()
        val fks = driver.stringColumn("PRAGMA foreign_key_list(`dashboard_card`)")
        // PRAGMA foreign_key_list 每行 8 列：id,seq,table,from,to,on_update,on_delete,match
        val rows = mutableListOf<List<String>>()
        driver.executeQuery(
            identifier = null,
            sql = "PRAGMA foreign_key_list(`dashboard_card`)",
            mapper = { cursor ->
                while (cursor.next().value) {
                    rows += (0 until 8).map { cursor.getString(it).orEmpty() }
                }
                QueryResult.Value(Unit)
            },
            parameters = 0,
        )
        assertEquals(1, rows.size, "dashboard_card 应只有 1 个外键，实际：${fks.size}")
        val fk = rows.single()
        assertEquals("dashboard_tab", fk[2], "外键应指向 dashboard_tab")
        assertEquals("tabId", fk[3], "外键列应为 tabId")
        assertEquals("tabId", fk[4], "被引用列应为 tabId")
        assertEquals("CASCADE", fk[6], "删除行为必须是 CASCADE")
    }

    @Test
    fun 当前schema可空列清单一致() {
        val driver = open()
        val nullable = mutableListOf<String>()
        EXPECTED_SCHEMA_COLUMNS.keys.forEach { table ->
            driver.executeQuery(
                identifier = null,
                sql = "PRAGMA table_info(`$table`)",
                mapper = { cursor ->
                    while (cursor.next().value) {
                        val name = cursor.getString(1).orEmpty()
                        val notNull = (cursor.getLong(3) ?: 0L) == 1L
                        val pk = (cursor.getLong(5) ?: 0L) > 0L
                        if (!notNull && !pk) nullable += "$table.$name"
                    }
                    QueryResult.Value(Unit)
                },
                parameters = 0,
            )
        }
        assertEquals(
            listOf(
                "dashboard_card.configJson",
                "dashboard_card.metricKey",
                "dashboard_card.sourceKey",
                "plugin_instance.deletedAt",
                "plugin_package.activeHash",
                "plugin_package.pendingHash",
                "plugin_package.trustedAt",
                "plugin_package_version.revokedAt",
                "plugin_package_version.trustedAt",
                "remote_profile.lastHostDeviceId",
                "remote_profile.lastSessionId",
                "remote_profile.lastWorkspaceId",
                "remote_profile.membershipId",
                "remote_session_cache.title",
                "streak.lastDate",
                "workflow_run.finishedAt",
            ),
            nullable.sorted(),
            "可空列清单必须与当前 schema 一致",
        )
    }
}

/** 读某表的列签名（按 cid 顺序） */
private fun SqlDriver.columnsOf(table: String): List<String> {
    val out = mutableListOf<String>()
    executeQuery(
        identifier = null,
        sql = "PRAGMA table_info(`$table`)",
        mapper = { cursor ->
            while (cursor.next().value) {
                val name = cursor.getString(1).orEmpty()
                val type = cursor.getString(2).orEmpty()
                val notNull = (cursor.getLong(3) ?: 0L) == 1L
                val pk = (cursor.getLong(5) ?: 0L).toInt()
                val flags = buildString {
                    append(if (notNull) "NN" else "--")
                    if (pk > 0) append(" PK$pk")
                }
                out += "$name|$type|$flags"
            }
            QueryResult.Value(Unit)
        },
        parameters = 0,
    )
    return out
}

private fun SqlDriver.stringColumn(sql: String): List<String> {
    val out = mutableListOf<String>()
    executeQuery(
        identifier = null,
        sql = sql,
        mapper = { cursor ->
            while (cursor.next().value) { cursor.getString(0)?.let { out += it } }
            QueryResult.Value(Unit)
        },
        parameters = 0,
    )
    return out
}

/**
 * 期望结构以 Room v18 的列定义为基线，并在末尾追加 SQLDelight migration 18/19 新增表。
 *
 * 格式：`列名|声明类型|NN 或 --|PK<n>`
 * 列顺序也必须一致——v18 的列序是固定的，中途插入列会让 ALTER 语义对不上。
 */
private val EXPECTED_SCHEMA_COLUMNS: Map<String, List<String>> = mapOf(
    "task" to listOf(
        "id|INTEGER|NN PK1", "title|TEXT|NN", "sourceType|TEXT|NN", "metricBucket|TEXT|NN",
        "threshold|REAL|NN", "weight|REAL|NN", "remindLevel|INTEGER|NN",
        "windowStartMinute|INTEGER|NN", "windowEndMinute|INTEGER|NN", "enabled|INTEGER|NN",
        "windows|TEXT|NN", "startDate|TEXT|NN", "endDate|TEXT|NN", "repeatType|TEXT|NN",
        "weekdayMask|TEXT|NN", "anchorDay|INTEGER|NN", "anchorMonth|INTEGER|NN",
        "ruleId|INTEGER|NN", "timeSource|TEXT|NN", "doneRemindLevel|INTEGER|NN",
        "doneToastEnabled|INTEGER|NN", "windowOffsetMinutes|INTEGER|NN", "updatedAt|INTEGER|NN",
        "instanceId|TEXT|NN",
    ),
    "daily_record" to listOf(
        "taskId|INTEGER|NN PK1", "date|TEXT|NN PK2", "value|REAL|NN",
        "completed|INTEGER|NN", "score|REAL|NN", "origin|TEXT|NN", "updatedAt|INTEGER|NN",
    ),
    "metric" to listOf(
        "sourceType|TEXT|NN PK1", "date|TEXT|NN PK3", "bucket|TEXT|NN PK4", "value|REAL|NN",
        "updatedAt|INTEGER|NN", "instanceId|TEXT|NN PK2",
    ),
    "streak" to listOf(
        "taskId|INTEGER|NN PK1", "currentStreak|INTEGER|NN", "bestStreak|INTEGER|NN", "lastDate|TEXT|--",
    ),
    "notification_log" to listOf(
        "id|INTEGER|NN PK1", "taskId|INTEGER|NN", "remindLevel|INTEGER|NN",
        "triggeredAt|INTEGER|NN", "delivered|INTEGER|NN", "note|TEXT|NN", "createdAt|INTEGER|NN",
    ),
    "source_health" to listOf(
        "sourceType|TEXT|NN PK1", "healthy|INTEGER|NN", "lastSuccessAt|INTEGER|NN",
        "message|TEXT|NN", "instanceId|TEXT|NN PK2",
    ),
    "raw_notification" to listOf(
        "id|INTEGER|NN PK1", "packageName|TEXT|NN", "title|TEXT|NN", "text|TEXT|NN",
        "matchedSources|TEXT|NN", "postedAt|INTEGER|NN",
    ),
    "capture_rule" to listOf(
        "id|INTEGER|NN PK1", "packageName|TEXT|NN", "sourceName|TEXT|NN", "bucketName|TEXT|NN",
        "includeKeywords|TEXT|NN", "excludeKeywords|TEXT|NN", "timeRegex|TEXT|NN",
        "windowStartMinute|INTEGER|NN", "windowEndMinute|INTEGER|NN", "dailyOnce|INTEGER|NN",
        "enabled|INTEGER|NN", "createdAt|INTEGER|NN", "windows|TEXT|NN", "startDate|TEXT|NN",
        "endDate|TEXT|NN", "repeatType|TEXT|NN", "weekdayMask|TEXT|NN",
        "anchorDay|INTEGER|NN", "anchorMonth|INTEGER|NN", "updatedAt|INTEGER|NN",
        "instanceId|TEXT|NN",
    ),
    "custom_source" to listOf(
        "id|INTEGER|NN PK1", "displayName|TEXT|NN", "bucket|TEXT|NN", "createdAt|INTEGER|NN",
        "updatedAt|INTEGER|NN",
    ),
    "app_usage" to listOf(
        "date|TEXT|NN PK1", "packageName|TEXT|NN PK2", "minutes|REAL|NN", "label|TEXT|NN",
    ),
    "plugin_credential" to listOf(
        "pluginId|TEXT|NN PK1", "slot|TEXT|NN PK3", "cipherText|TEXT|NN",
        "updatedAt|INTEGER|NN", "instanceId|TEXT|NN PK2", "secret|INTEGER|NN",
    ),
    "plugin_credential_hint" to listOf(
        "pluginId|TEXT|NN PK1", "instanceId|TEXT|NN PK2", "slot|TEXT|NN PK3",
        "updatedAt|INTEGER|NN",
    ),
    "dashboard_tab" to listOf(
        "tabId|TEXT|NN PK1", "name|TEXT|NN", "order|INTEGER|NN", "isBuiltin|INTEGER|NN",
        "enabled|INTEGER|NN", "updatedAt|INTEGER|NN",
    ),
    "dashboard_card" to listOf(
        "cardId|TEXT|NN PK1", "type|TEXT|NN", "sourceKey|TEXT|--", "metricKey|TEXT|--",
        "order|INTEGER|NN", "tabId|TEXT|NN", "configJson|TEXT|--", "enabled|INTEGER|NN",
        "updatedAt|INTEGER|NN", "instanceId|TEXT|NN",
    ),
    "sync_uid" to listOf(
        "kind|TEXT|NN PK1", "localId|INTEGER|NN PK2", "uid|TEXT|NN",
    ),
    "sync_tombstone" to listOf(
        "kind|TEXT|NN PK1", "uid|TEXT|NN PK2", "deletedAt|INTEGER|NN",
    ),
    "app_log" to listOf(
        "id|INTEGER|NN PK1", "level|TEXT|NN", "tag|TEXT|NN", "location|TEXT|NN",
        "message|TEXT|NN", "time|INTEGER|NN",
    ),
    "plugin_raw_record" to listOf(
        "id|INTEGER|NN PK1", "pluginId|TEXT|NN", "date|TEXT|NN", "metricKey|TEXT|NN",
        "timestamp|INTEGER|NN", "value|REAL|NN", "detail|TEXT|NN", "seq|INTEGER|NN",
        "instanceId|TEXT|NN",
    ),
    "plugin_metric_query" to listOf(
        "pluginId|TEXT|NN PK1", "date|TEXT|NN PK3", "metricKey|TEXT|NN PK4",
        "instanceId|TEXT|NN PK2",
    ),
    "plugin_instance" to listOf(
        "instanceId|TEXT|NN PK2", "pluginId|TEXT|NN PK1", "label|TEXT|NN",
        "createdAt|INTEGER|NN", "updatedAt|INTEGER|NN", "deletedAt|INTEGER|--",
    ),
    // 22.sqm 新增：插件数据集总线。全部 NOT NULL，主键用组合键（不是自增 id + 唯一索引）
    "plugin_dataset" to listOf(
        "providerPluginId|TEXT|NN PK1", "providerInstanceId|TEXT|NN PK2",
        "datasetKey|TEXT|NN PK3", "schemaVersion|INTEGER|NN", "seq|INTEGER|NN",
        "recordId|TEXT|NN PK4", "timestamp|INTEGER|NN", "payload|TEXT|NN",
        "bytes|INTEGER|NN", "createdAt|INTEGER|NN", "updatedAt|INTEGER|NN",
    ),
    "plugin_dataset_state" to listOf(
        "providerPluginId|TEXT|NN PK1", "providerInstanceId|TEXT|NN PK2",
        "datasetKey|TEXT|NN PK3", "schemaVersion|INTEGER|NN", "cursor|TEXT|NN",
        "lastSeq|INTEGER|NN", "updatedAt|INTEGER|NN",
    ),
    "plugin_dataset_grant" to listOf(
        "consumerPluginId|TEXT|NN PK1", "providerPluginId|TEXT|NN PK2",
        "providerInstanceId|TEXT|NN PK3", "datasetKey|TEXT|NN PK4",
        "schemaVersion|INTEGER|NN PK5", "declarationDigest|TEXT|NN", "grantedAt|INTEGER|NN",
    ),
    // 18.sqm 新增。全部 NOT NULL：元数据缺任何一项都没法正确展示，
    // 允许为空只会把问题推迟到读取侧，变成又一处「查不到就猜」
    "metric_meta" to listOf(
        "sourceType|TEXT|NN PK1", "pluginId|TEXT|NN", "metricKey|TEXT|NN",
        "displayName|TEXT|NN", "unit|TEXT|NN", "bucket|TEXT|NN", "updatedAt|INTEGER|NN",
    ),
    "remote_profile" to listOf(
        "id|INTEGER|NN PK1", "serverUrl|TEXT|NN", "deviceId|TEXT|NN", "membershipId|TEXT|--",
        "lastHostDeviceId|TEXT|--", "lastWorkspaceId|TEXT|--", "lastSessionId|TEXT|--", "updatedAt|INTEGER|NN",
    ),
    "remote_session_cache" to listOf(
        "sessionId|TEXT|NN PK1", "hostDeviceId|TEXT|NN", "title|TEXT|--", "updatedAt|INTEGER|NN",
        "running|INTEGER|NN", "blank|INTEGER|NN",
    ),
    // 25.sqm 新增：插件包元数据、版本缓存与应用设置
    "plugin_package" to listOf(
        "pluginId|TEXT|NN PK1", "activeHash|TEXT|--", "pendingHash|TEXT|--",
        "enabled|INTEGER|NN", "trustState|TEXT|NN", "highestVersionCode|INTEGER|NN",
        "installedAt|INTEGER|NN", "trustedAt|INTEGER|--", "updatedAt|INTEGER|NN",
    ),
    "plugin_package_version" to listOf(
        "pluginId|TEXT|NN PK1", "blobHash|TEXT|NN PK2", "contentHash|TEXT|NN",
        "manifestDigest|TEXT|NN", "versionName|TEXT|NN", "versionCode|INTEGER|NN",
        "manifestJson|TEXT|NN", "logoDataUri|TEXT|NN", "manifestParserVersion|INTEGER|NN",
        "sizeBytes|INTEGER|NN", "installedAt|INTEGER|NN", "trustedAt|INTEGER|--",
        "revokedAt|INTEGER|--",
    ),
    "app_setting" to listOf(
        "key|TEXT|NN PK1", "value|TEXT|NN", "valueType|TEXT|NN", "updatedAt|INTEGER|NN",
    ),
    // 23.sqm 新增：任务编排定义与运行记录
    "workflow_job" to listOf(
        "id|INTEGER|NN PK1", "name|TEXT|NN", "enabled|INTEGER|NN", "matchMode|TEXT|NN",
        "triggersJson|TEXT|NN", "actionsJson|TEXT|NN", "remindLevel|INTEGER|NN",
        "finishRemindLevel|INTEGER|NN", "satisfiedTriggers|TEXT|NN", "updatedAt|INTEGER|NN",
    ),
    "workflow_run" to listOf(
        "id|INTEGER|NN PK1", "jobId|INTEGER|NN", "triggerKind|TEXT|NN", "startedAt|INTEGER|NN",
        "finishedAt|INTEGER|--", "status|TEXT|NN", "message|TEXT|NN",
    ),
)
