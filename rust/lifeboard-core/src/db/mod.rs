//! SQLite 打开、版本迁移与单写者约束（Phase 3.2）。

pub mod plugin_package;
pub mod schema;
pub mod settings;

use rusqlite::Connection;
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

/// 与 Kotlin SQLDelight 对齐的 schema 版本（`25.sqm` 是 v25 → v26）。
pub const SCHEMA_VERSION: i64 = 26;

/// 进程内单写者登记表。
///
/// 同一路径只允许一个 [`Db`] 持有写连接：桌面壳与（未来）Android 核心都把
/// 数据库当唯一真源，两个写连接会带来 WAL 争用与「谁最后写谁赢」的隐蔽问题。
/// 跨进程约束由 SQLite 自身的文件锁保证；这里把同进程的误用提前拦下。
fn writers() -> &'static Mutex<HashSet<PathBuf>> {
    static WRITERS: OnceLock<Mutex<HashSet<PathBuf>>> = OnceLock::new();
    WRITERS.get_or_init(|| Mutex::new(HashSet::new()))
}

/// 已打开的数据库句柄。
pub struct Db {
    path: PathBuf,
    /// 单连接 + 互斥：SQLite 写事务串行，避免多线程交错
    conn: Mutex<Connection>,
}

impl Db {
    /// 打开（或新建）数据库并把版本迁到 [`SCHEMA_VERSION`]。
    ///
    /// - `user_version = 0`：视为新库，按 `.sq` 结构建表；
    /// - `1..=23`：依次执行同一套 `.sqm`；
    /// - `> 24`：拒绝打开，避免旧核心写坏新库。
    pub fn open(path: impl AsRef<Path>) -> Result<Db, String> {
        let path = path.as_ref().to_path_buf();
        // 先把父目录建出来，登记键才能拿到稳定的规范路径
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("创建数据库目录失败（{}）：{e}", parent.display()))?;
        }
        let key = normalize(&path);

        {
            let mut guard = writers().lock().map_err(|e| format!("单写者登记表不可用：{e}"))?;
            if guard.contains(&key) {
                return Err(format!(
                    "数据库已被另一个核心实例打开（单写者）：{}",
                    path.display()
                ));
            }
            guard.insert(key.clone());
        }

        match open_connection(&path) {
            Ok(conn) => Ok(Db { path, conn: Mutex::new(conn) }),
            Err(error) => {
                release(&key);
                Err(error)
            }
        }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// 读当前 schema 版本。
    pub fn user_version(&self) -> Result<i64, String> {
        let conn = self.conn.lock().map_err(|e| format!("数据库连接不可用：{e}"))?;
        read_user_version(&conn)
    }

    /// 借用写连接执行一次操作；闭包返回 `Err` 不会自动回滚，需要事务时自行 `BEGIN`。
    pub fn with_writer<T>(
        &self,
        f: impl FnOnce(&mut Connection) -> Result<T, String>,
    ) -> Result<T, String> {
        let mut conn = self.conn.lock().map_err(|e| format!("数据库连接不可用：{e}"))?;
        f(&mut conn)
    }
}

impl Drop for Db {
    fn drop(&mut self) {
        release(&normalize(&self.path));
    }
}

fn normalize(path: &Path) -> PathBuf {
    // 文件本身可能还不存在（新库），所以规范化父目录再拼文件名；
    // 直接 canonicalize 文件会在「首次打开」与「再次打开」得到两个不同的键
    if let (Some(parent), Some(name)) = (path.parent(), path.file_name()) {
        if let Ok(canonical_parent) = parent.canonicalize() {
            return canonical_parent.join(name);
        }
    }
    path.to_path_buf()
}

fn release(key: &Path) {
    if let Ok(mut guard) = writers().lock() {
        guard.remove(key);
    }
}

fn open_connection(path: &Path) -> Result<Connection, String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("创建数据库目录失败（{}）：{e}", parent.display()))?;
    }
    let conn = Connection::open(path).map_err(|e| format!("打开数据库失败：{e}"))?;
    // WAL + 5s 忙等：与 Kotlin 侧桌面/Android 的打开参数保持一致
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;\nPRAGMA synchronous = NORMAL;\n\
         PRAGMA foreign_keys = ON;\nPRAGMA busy_timeout = 5000;",
    )
    .map_err(|e| format!("设置数据库 PRAGMA 失败：{e}"))?;
    // 升级前先留一份现场：桌面壳走 Rust 核心，不像 Kotlin 驱动那样自带备份，
    // 漏掉这一步会让「迁移失败可回滚」只停留在计划里。
    let current = read_user_version(&conn)?;
    if current == 0 {
        // 新库：先启用增量回收（必须在建表前设置才生效）
        let _ = conn.execute_batch("PRAGMA auto_vacuum = INCREMENTAL");
    }
    if current > 0 && current < SCHEMA_VERSION {
        // 统一备份：迁移前额外生成一份 `.lbbackup.zip`（旧 schema 无包表时只备数据库）
        if let Err(error) = crate::services::backup::backup_before_migration(&conn, path, current) {
            eprintln!("[lifeboard-core] 迁移前统一备份失败（保留 .bak 回退）：{error}");
        }
        backup_before_migration(path, current)?;
    }
    migrate(&conn)?;
    Ok(conn)
}

/// 把数据库文件连同 `-wal` / `-shm` 复制到 `<库名>.pre-migration-v{版本}.bak`。
///
/// 已存在同名备份时不覆盖：第一次升级失败的现场比第二次重试更有诊断价值。
fn backup_before_migration(path: &Path, from_version: i64) -> Result<(), String> {
    let target = path.with_file_name(format!(
        "{}.pre-migration-v{from_version}.bak",
        path.file_name().and_then(|name| name.to_str()).unwrap_or("lifeboard.db")
    ));
    if target.exists() {
        return Ok(());
    }
    fs::copy(path, &target)
        .map_err(|e| format!("迁移前备份失败（{}）：{e}", target.display()))?;
    for suffix in ["-wal", "-shm"] {
        let side = PathBuf::from(format!("{}{suffix}", path.display()));
        if side.exists() {
            let side_target = PathBuf::from(format!("{}{suffix}", target.display()));
            fs::copy(&side, &side_target)
                .map_err(|e| format!("迁移前备份失败（{}）：{e}", side_target.display()))?;
        }
    }
    Ok(())
}

fn migrate(conn: &Connection) -> Result<(), String> {
    let current = read_user_version(conn)?;
    if current > SCHEMA_VERSION {
        return Err(format!(
            "数据库版本 {current} 高于核心支持的 {SCHEMA_VERSION}，拒绝降级打开"
        ));
    }
    if current == SCHEMA_VERSION {
        return Ok(());
    }

    let tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("开启迁移事务失败：{e}"))?;
    if current == 0 {
        // 新库：直接用同一套 `.sq` 结构初始化，随后把版本对齐到当前
        tx.execute_batch(&schema::current_schema_ddl())
            .map_err(|e| format!("创建初始结构失败：{e}"))?;
    } else {
        let mut version = current;
        while version < SCHEMA_VERSION {
            let sql = schema::migration_sql(version)
                .ok_or_else(|| format!("缺少 v{version} 的迁移文件"))?;
            tx.execute_batch(sql)
                .map_err(|e| format!("执行 {version}.sqm（v{version} → v{}）失败：{e}", version + 1))?;
            version += 1;
        }
    }
    tx.pragma_update(None, "user_version", SCHEMA_VERSION)
        .map_err(|e| format!("写入 user_version 失败：{e}"))?;
    tx.commit().map_err(|e| format!("提交迁移失败：{e}"))?;

    let after = read_user_version(conn)?;
    if after != SCHEMA_VERSION {
        return Err(format!(
            "迁移后版本异常：期望 {SCHEMA_VERSION}，实际 {after}"
        ));
    }
    Ok(())
}

fn read_user_version(conn: &Connection) -> Result<i64, String> {
    conn.query_row("PRAGMA user_version", [], |row| row.get(0))
        .map_err(|e| format!("读取 user_version 失败：{e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_path(tag: &str) -> PathBuf {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!(
            "lifeboard_core_{tag}_{}_{}_{nanos}.db",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::SeqCst)
        ))
    }

    fn cleanup(path: &Path) {
        for suffix in ["", "-wal", "-shm"] {
            let _ = fs::remove_file(format!("{}{suffix}", path.display()));
        }
    }

    #[test]
    fn 新库按当前结构建表并置为当前版本() {
        let path = temp_path("fresh");
        let db = Db::open(&path).unwrap();
        assert_eq!(db.user_version().unwrap(), SCHEMA_VERSION);

        let tables = db
            .with_writer(|conn| {
                let mut stmt = conn
                    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
                    .map_err(|e| e.to_string())?;
                let names = stmt
                    .query_map([], |row| row.get::<_, String>(0))
                    .map_err(|e| e.to_string())?
                    .collect::<Result<Vec<_>, _>>()
                    .map_err(|e| e.to_string())?;
                Ok(names)
            })
            .unwrap();

        for expected in [
            "metric",
            "dashboard_tab",
            "remote_profile",
            "remote_session_cache",
            "sync_uid",
            "sync_tombstone",
        ] {
            assert!(tables.iter().any(|name| name == expected), "缺少表 {expected}");
        }
        drop(db);
        cleanup(&path);
    }

    /// 构造 v20 结构：当前 `.sq` 去掉 20.sqm 与 21.sqm 新增的表、列与索引。
    ///
    /// `metric_meta` 本来就有 `updatedAt`，因此按建表语句跟踪当前表名，只删
    /// 20.sqm 涉及的七张表里的那一列。21.sqm 重建主键的四张表还要把
    /// `PRIMARY KEY` 里的 `instanceId` 去掉——SQLite 不能直接改主键，
    /// 这里用文本还原出升级前的形状。
    fn v20_ddl() -> String {
        let ddl = schema::current_schema_ddl();

        // 20.sqm 的同步表、21.sqm 的实例表，以及 21.sqm 重建过、列里带了
        // instanceId 的索引，都不属于 v20；直接整条语句剔除。
        let stripped = ddl
            .split(';')
            .filter(|statement| {
                !statement.contains("sync_uid")
                    && !statement.contains("sync_tombstone")
                    && !statement.contains("plugin_instance")
                    && !statement.contains("plugin_dataset")
                    && !statement.contains("workflow_job")
                    && !statement.contains("workflow_run")
                    && !statement.contains("plugin_credential_hint")
                    && !statement.contains("plugin_package")
                    && !statement.contains("app_setting")
                    && !(statement.trim_start().starts_with("CREATE INDEX")
                        && statement.contains("instanceId"))
            })
            .collect::<Vec<_>>()
            .join(";");

        let touched = [
            "task",
            "capture_rule",
            "custom_source",
            "daily_record",
            "metric",
            "dashboard_tab",
            "dashboard_card",
        ];
        let mut out = String::new();
        let mut table = String::new();
        for line in stripped.lines() {
            let trimmed = line.trim_start();
            if let Some(rest) = trimmed.strip_prefix("CREATE TABLE `") {
                table = rest.split('`').next().unwrap_or("").to_string();
            }
            if touched.contains(&table.as_str()) && trimmed.starts_with("`updatedAt`") {
                continue;
            }
            if trimmed.starts_with("`instanceId`") {
                continue;
            }
            // 24.sqm 新增的列，不属于 v20 结构
            if table == "plugin_credential" && trimmed.starts_with("`secret`") {
                continue;
            }
            out.push_str(line);
            out.push('\n');
        }
        // 删掉最后一列后可能留下 `,` 紧跟 `)` 的悬空逗号；
        // 重建主键的四张表还要把主键列里的 instanceId 去掉。
        out.replace(",\n)", "\n)")
            .replace(",;", ";")
            .replace(
                "PRIMARY KEY(`sourceType`, `instanceId`, `date`, `bucket`)",
                "PRIMARY KEY(`sourceType`, `date`, `bucket`)",
            )
            .replace(
                "PRIMARY KEY(`sourceType`, `instanceId`)",
                "PRIMARY KEY(`sourceType`)",
            )
            .replace(
                "PRIMARY KEY(`pluginId`, `instanceId`, `slot`)",
                "PRIMARY KEY(`pluginId`, `slot`)",
            )
            .replace(
                "PRIMARY KEY(`pluginId`, `instanceId`, `date`, `metricKey`)",
                "PRIMARY KEY(`pluginId`, `date`, `metricKey`)",
            )
    }

    #[test]
    fn 旧库从20迁移到当前版本() {
        let path = temp_path("upgrade");
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch(&v20_ddl()).unwrap();
            conn.pragma_update(None, "user_version", 20).unwrap();
        }

        let db = Db::open(&path).unwrap();
        assert_eq!(db.user_version().unwrap(), SCHEMA_VERSION);
        let backup = path.with_file_name(format!(
            "{}.pre-migration-v20.bak",
            path.file_name().unwrap().to_str().unwrap()
        ));
        assert!(backup.exists(), "迁移前必须自动备份");
        let (has_sync, has_updated_at, has_instance_column, has_instance_table) = db
            .with_writer(|conn| {
                let has_sync: i64 = conn
                    .query_row(
                        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' \
                         AND name IN ('sync_uid', 'sync_tombstone')",
                        [],
                        |row| row.get(0),
                    )
                    .map_err(|e| e.to_string())?;
                let has_updated_at: i64 = conn
                    .query_row(
                        "SELECT COUNT(*) FROM pragma_table_info('task') WHERE name = 'updatedAt'",
                        [],
                        |row| row.get(0),
                    )
                    .map_err(|e| e.to_string())?;
                let has_instance_column: i64 = conn
                    .query_row(
                        "SELECT COUNT(*) FROM pragma_table_info('metric') WHERE name = 'instanceId'",
                        [],
                        |row| row.get(0),
                    )
                    .map_err(|e| e.to_string())?;
                let has_instance_table: i64 = conn
                    .query_row(
                        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' \
                         AND name = 'plugin_instance'",
                        [],
                        |row| row.get(0),
                    )
                    .map_err(|e| e.to_string())?;
                Ok((has_sync, has_updated_at, has_instance_column, has_instance_table))
            })
            .unwrap();
        assert_eq!(has_sync, 2);
        assert_eq!(has_updated_at, 1);
        assert_eq!(has_instance_column, 1);
        assert_eq!(has_instance_table, 1);
        drop(db);
        let _ = fs::remove_file(&backup);
        cleanup(&path);
    }

    #[test]
    fn 更高版本的库拒绝打开() {
        let path = temp_path("newer");
        {
            let conn = Connection::open(&path).unwrap();
            conn.pragma_update(None, "user_version", SCHEMA_VERSION + 1)
                .unwrap();
        }
        let error = match Db::open(&path) {
            Ok(db) => {
                drop(db);
                panic!("更高版本的库不应被打开");
            }
            Err(error) => error,
        };
        assert!(error.contains("高于核心支持"), "实际错误：{error}");
        cleanup(&path);
    }

    #[test]
    fn 同一路径只允许一个写连接() {
        let path = temp_path("single");
        let db = Db::open(&path).unwrap();
        let second = Db::open(&path);
        assert!(second.is_err());
        assert!(second.err().unwrap().contains("单写者"));

        drop(db);
        // 释放后可以重新打开，说明登记表没有残留
        let reopened = Db::open(&path).unwrap();
        assert_eq!(reopened.user_version().unwrap(), SCHEMA_VERSION);
        drop(reopened);
        cleanup(&path);
    }

    /// 跨语言一致性抽查：打开一份 Kotlin 侧真实生成的数据库副本。
    ///
    /// 未设置 `LIFEBOARD_DB_FIXTURE` 时跳过，避免把本机路径写死进测试。
    #[test]
    fn 可打开Kotlin生成的真实库() {
        let Ok(path) = std::env::var("LIFEBOARD_DB_FIXTURE") else {
            return;
        };
        let db = Db::open(&path).unwrap();
        assert_eq!(db.user_version().unwrap(), SCHEMA_VERSION);
        let metrics_exist = db
            .with_writer(|conn| {
                conn.query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'metric'",
                    [],
                    |row| row.get::<_, i64>(0),
                )
                .map_err(|e| e.to_string())
            })
            .unwrap();
        assert_eq!(metrics_exist, 1);
    }
}
