//! 数据库 schema 与迁移的唯一来源（D9）。
//!
//! **不在这里写 SQL**：基线结构与增量迁移都直接嵌入 Kotlin 侧 SQLDelight 的
//! 同一批文件（`.sq` 定义当前结构，`migrations/*.sqm` 是增量），避免 Rust 与
//! Kotlin 各维护一条迁移链后悄悄分叉。
//!
//! - 新库：执行 `.sq` 里的 `CREATE TABLE/INDEX`，版本直接置为 [`crate::db::SCHEMA_VERSION`]；
//! - 旧库：按 `user_version` 依次执行 `.sqm`（`N.sqm` 表示 vN → vN+1）。

/// 当前结构定义（SQLDelight `.sq`）。
///
/// 只取 `CREATE TABLE` / `CREATE INDEX` 语句：`.sq` 后面还有命名查询，
/// 它们不属于结构，执行到 SQLite 会直接报错。
const STRUCTURE_FILES: &[&str] = &[
    include_str!("../../../../shared/src/commonMain/sqldelight/com/lifeboard/shared/db/Dashboard.sq"),
    include_str!("../../../../shared/src/commonMain/sqldelight/com/lifeboard/shared/db/Log.sq"),
    include_str!("../../../../shared/src/commonMain/sqldelight/com/lifeboard/shared/db/Metric.sq"),
    include_str!("../../../../shared/src/commonMain/sqldelight/com/lifeboard/shared/db/Notice.sq"),
    include_str!("../../../../shared/src/commonMain/sqldelight/com/lifeboard/shared/db/Plugin.sq"),
    include_str!("../../../../shared/src/commonMain/sqldelight/com/lifeboard/shared/db/PluginInstance.sq"),
    include_str!("../../../../shared/src/commonMain/sqldelight/com/lifeboard/shared/db/PluginPackage.sq"),
    include_str!("../../../../shared/src/commonMain/sqldelight/com/lifeboard/shared/db/Remote.sq"),
    include_str!("../../../../shared/src/commonMain/sqldelight/com/lifeboard/shared/db/Sync.sq"),
    include_str!("../../../../shared/src/commonMain/sqldelight/com/lifeboard/shared/db/Task.sq"),
    include_str!("../../../../shared/src/commonMain/sqldelight/com/lifeboard/shared/db/Workflow.sq"),
];

/// 增量迁移，下标 0 对应 `1.sqm`（v1 → v2）。
const MIGRATIONS: &[&str] = &[
    include_str!("../../../../shared/src/commonMain/sqldelight/com/lifeboard/shared/db/migrations/1.sqm"),
    include_str!("../../../../shared/src/commonMain/sqldelight/com/lifeboard/shared/db/migrations/2.sqm"),
    include_str!("../../../../shared/src/commonMain/sqldelight/com/lifeboard/shared/db/migrations/3.sqm"),
    include_str!("../../../../shared/src/commonMain/sqldelight/com/lifeboard/shared/db/migrations/4.sqm"),
    include_str!("../../../../shared/src/commonMain/sqldelight/com/lifeboard/shared/db/migrations/5.sqm"),
    include_str!("../../../../shared/src/commonMain/sqldelight/com/lifeboard/shared/db/migrations/6.sqm"),
    include_str!("../../../../shared/src/commonMain/sqldelight/com/lifeboard/shared/db/migrations/7.sqm"),
    include_str!("../../../../shared/src/commonMain/sqldelight/com/lifeboard/shared/db/migrations/8.sqm"),
    include_str!("../../../../shared/src/commonMain/sqldelight/com/lifeboard/shared/db/migrations/9.sqm"),
    include_str!("../../../../shared/src/commonMain/sqldelight/com/lifeboard/shared/db/migrations/10.sqm"),
    include_str!("../../../../shared/src/commonMain/sqldelight/com/lifeboard/shared/db/migrations/11.sqm"),
    include_str!("../../../../shared/src/commonMain/sqldelight/com/lifeboard/shared/db/migrations/12.sqm"),
    include_str!("../../../../shared/src/commonMain/sqldelight/com/lifeboard/shared/db/migrations/13.sqm"),
    include_str!("../../../../shared/src/commonMain/sqldelight/com/lifeboard/shared/db/migrations/14.sqm"),
    include_str!("../../../../shared/src/commonMain/sqldelight/com/lifeboard/shared/db/migrations/15.sqm"),
    include_str!("../../../../shared/src/commonMain/sqldelight/com/lifeboard/shared/db/migrations/16.sqm"),
    include_str!("../../../../shared/src/commonMain/sqldelight/com/lifeboard/shared/db/migrations/17.sqm"),
    include_str!("../../../../shared/src/commonMain/sqldelight/com/lifeboard/shared/db/migrations/18.sqm"),
    include_str!("../../../../shared/src/commonMain/sqldelight/com/lifeboard/shared/db/migrations/19.sqm"),
    include_str!("../../../../shared/src/commonMain/sqldelight/com/lifeboard/shared/db/migrations/20.sqm"),
    include_str!("../../../../shared/src/commonMain/sqldelight/com/lifeboard/shared/db/migrations/21.sqm"),
    include_str!("../../../../shared/src/commonMain/sqldelight/com/lifeboard/shared/db/migrations/22.sqm"),
    include_str!("../../../../shared/src/commonMain/sqldelight/com/lifeboard/shared/db/migrations/23.sqm"),
    include_str!("../../../../shared/src/commonMain/sqldelight/com/lifeboard/shared/db/migrations/24.sqm"),
    include_str!("../../../../shared/src/commonMain/sqldelight/com/lifeboard/shared/db/migrations/25.sqm"),
];

/// 当前结构的建表语句（仅供新库初始化）。
pub fn current_schema_ddl() -> String {
    let mut ddl = String::new();
    for content in STRUCTURE_FILES {
        ddl.push_str(&extract_create_statements(content));
        ddl.push('\n');
    }
    ddl
}

/// 取 `from_version` 之后应执行的第一个迁移；不存在返回 `None`。
///
/// 例：`user_version = 19` → 返回 `19.sqm`；`user_version = 20` → `None`。
pub fn migration_sql(from_version: i64) -> Option<&'static str> {
    if from_version < 1 || from_version > MIGRATIONS.len() as i64 {
        return None;
    }
    Some(MIGRATIONS[(from_version - 1) as usize])
}

/// 提取 `.sq` 中的 `CREATE TABLE` / `CREATE INDEX` 语句。
///
/// 只按「行首关键字 + 分号结尾」识别：DDL 里没有嵌套分号，命名查询也不以
/// `CREATE` 开头，因此不需要完整 SQL 解析器。
fn extract_create_statements(content: &str) -> String {
    let mut out = String::new();
    let mut current: Option<String> = None;

    for raw in content.lines() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with("--") {
            continue;
        }
        match current.as_mut() {
            None => {
                if line.starts_with("CREATE TABLE") || line.starts_with("CREATE INDEX") {
                    if line.ends_with(';') {
                        // 单行 DDL（例如单行 `CREATE INDEX ...;`）在起始行就带分号，
                        // 必须当场收尾；否则会把后面的命名查询一并吞进来
                        out.push_str(line);
                        out.push('\n');
                    } else {
                        current = Some(format!("{line}\n"));
                    }
                }
            }
            Some(statement) => {
                statement.push_str(line);
                statement.push('\n');
                if line.ends_with(';') {
                    out.push_str(statement);
                    out.push('\n');
                    current = None;
                }
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 当前结构只包含建表与索引语句() {
        let ddl = current_schema_ddl();
        assert!(ddl.contains("CREATE TABLE `metric`"));
        assert!(ddl.contains("CREATE TABLE `remote_session_cache`"));
        assert!(ddl.contains("CREATE TABLE `plugin_dataset`"));
        assert!(ddl.contains("CREATE TABLE `workflow_job`"));
        assert!(ddl.contains("`satisfiedTriggers`"));
        assert!(ddl.contains("CREATE INDEX IF NOT EXISTS `index_metric_date`"));
        // 命名查询不能被当成 DDL 执行
        assert!(!ddl.contains("SELECT * FROM"));
    }

    #[test]
    fn 迁移编号与版本一一对应() {
        assert_eq!(MIGRATIONS.len(), 25);
        assert!(migration_sql(19).unwrap().contains("remote_profile"));
        assert!(migration_sql(20).unwrap().contains("sync_uid"));
        assert!(migration_sql(21).unwrap().contains("plugin_instance"));
        assert!(migration_sql(22).unwrap().contains("plugin_dataset"));
        assert!(migration_sql(23).unwrap().contains("workflow_job"));
        assert!(migration_sql(24).unwrap().contains("plugin_credential_hint"));
        assert!(migration_sql(25).unwrap().contains("plugin_package"));
        assert!(migration_sql(1).unwrap().contains("raw_notification"));
        assert!(migration_sql(26).is_none());
        assert!(migration_sql(0).is_none());
    }
}
