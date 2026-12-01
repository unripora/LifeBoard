//! 代理状态的持久化（对齐 Kotlin `PluginProxyStore`）。
//!
//! 配置 / 令牌 / 白名单覆盖共用一份 JSON；写盘走「临时文件 + 原子替换」，
//! 避免进程被杀后留下半截文件导致令牌静默丢失。审计只保留内存最近 500 条。

use super::types::{ProxyAuditEntry, ProxyConfig};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, VecDeque};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_AUDIT: usize = 500;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoreFile {
    #[serde(default)]
    config: ProxyConfig,
    #[serde(default)]
    tokens: BTreeMap<String, String>,
    #[serde(default)]
    allowlists: BTreeMap<String, Vec<String>>,
}

/// 代理状态持有者；调用方用 `Mutex` 包住即可（临界区只有内存操作与小文件写）。
pub struct ProxyStore {
    file: PathBuf,
    data: StoreFile,
    audit: VecDeque<ProxyAuditEntry>,
    counter: u64,
}

impl ProxyStore {
    pub fn open(file: impl AsRef<Path>) -> Self {
        let file = file.as_ref().to_path_buf();
        let data = Self::load(&file);
        Self { file, data, audit: VecDeque::new(), counter: 0 }
    }

    pub fn config(&self) -> ProxyConfig {
        self.data.config.clone()
    }

    pub fn update_config(&mut self, config: ProxyConfig) {
        self.data.config = config;
        self.persist();
    }

    /// 取插件令牌，没有则生成；`rotate=true` 强制换新。
    pub fn token_for(&mut self, plugin_id: &str, rotate: bool) -> String {
        if !rotate {
            if let Some(existing) = self.data.tokens.get(plugin_id) {
                return existing.clone();
            }
        }
        let token = self.new_token();
        self.data.tokens.insert(plugin_id.to_string(), token.clone());
        self.persist();
        token
    }

    /// 按令牌反查插件身份；端口侧唯一的身份来源。
    pub fn plugin_id_for_token(&self, token: &str) -> Option<&str> {
        if token.is_empty() {
            return None;
        }
        self.data
            .tokens
            .iter()
            .find(|(_, value)| value.as_str() == token)
            .map(|(key, _)| key.as_str())
    }

    pub fn allowlist_override(&self, plugin_id: &str) -> Option<Vec<String>> {
        self.data.allowlists.get(plugin_id).cloned()
    }

    /// `entries = None` 表示删除覆盖，回到 manifest。
    pub fn set_allowlist_override(&mut self, plugin_id: &str, entries: Option<Vec<String>>) {
        match entries {
            Some(entries) => {
                self.data.allowlists.insert(plugin_id.to_string(), entries);
            }
            None => {
                self.data.allowlists.remove(plugin_id);
            }
        }
        self.persist();
    }

    pub fn record(&mut self, entry: ProxyAuditEntry) {
        self.audit.push_front(entry);
        while self.audit.len() > MAX_AUDIT {
            self.audit.pop_back();
        }
    }

    pub fn records(&self, limit: usize) -> Vec<ProxyAuditEntry> {
        let limit = limit.clamp(1, MAX_AUDIT);
        self.audit.iter().take(limit).cloned().collect()
    }

    pub fn now_millis(&self) -> i64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0)
    }

    /// 32 字节令牌（十六进制）。
    ///
    /// 不引入 rand crate：`RandomState` 的种子来自操作系统随机源，
    /// 每次实例化取一次，再混入时间与计数器——代理令牌只用于本地插件身份，
    /// 足够不可预测；真正需要抗预测的凭据加解密走平台 SecretCodec。
    fn new_token(&mut self) -> String {
        use std::collections::hash_map::RandomState;
        use std::hash::{BuildHasher, Hasher};

        let mut out = String::with_capacity(64);
        for _ in 0..4 {
            let state = RandomState::new();
            let mut hasher = state.build_hasher();
            self.counter = self.counter.wrapping_add(1);
            hasher.write_i64(self.now_millis());
            hasher.write_u64(self.counter);
            out.push_str(&format!("{:016x}", hasher.finish()));
        }
        out
    }

    fn load(file: &Path) -> StoreFile {
        fs::read_to_string(file)
            .ok()
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or_default()
    }

    fn persist(&self) {
        let Some(parent) = self.file.parent() else {
            return;
        };
        if fs::create_dir_all(parent).is_err() {
            return;
        }
        let Ok(text) = serde_json::to_string(&self.data) else {
            return;
        };
        let tmp = self.file.with_extension("json.tmp");
        let Ok(mut handle) = fs::File::create(&tmp) else {
            return;
        };
        if handle.write_all(text.as_bytes()).is_err() {
            return;
        }
        drop(handle);
        // 失败时保留临时文件即可；旧文件仍然完整
        let _ = fs::rename(&tmp, &self.file);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_file() -> PathBuf {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        std::env::temp_dir().join(format!(
            "lifeboard_proxy_{}_{}_{nanos}.json",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::SeqCst)
        ))
    }

    #[test]
    fn 令牌可生成_可轮换_可按令牌反查() {
        let path = temp_file();
        let mut store = ProxyStore::open(&path);
        let token = store.token_for("dsh", false);
        assert_eq!(token.len(), 64);
        assert_eq!(store.token_for("dsh", false), token);
        assert_eq!(store.plugin_id_for_token(&token), Some("dsh"));

        let rotated = store.token_for("dsh", true);
        assert_ne!(rotated, token);
        assert_eq!(store.plugin_id_for_token(&token), None);
        assert_eq!(store.plugin_id_for_token(&rotated), Some("dsh"));
        assert_eq!(store.plugin_id_for_token(""), None);
        let _ = fs::remove_file(&path);
    }

    #[test]
    fn 配置与白名单覆盖可持久化() {
        let path = temp_file();
        {
            let mut store = ProxyStore::open(&path);
            store.update_config(ProxyConfig {
                enabled: true,
                port: 18080,
                ..Default::default()
            });
            store.set_allowlist_override("dsh", Some(vec!["api.example.com".into()]));
        }
        let reopened = ProxyStore::open(&path);
        assert!(reopened.config().enabled);
        assert_eq!(reopened.config().port, 18080);
        assert_eq!(
            reopened.allowlist_override("dsh"),
            Some(vec!["api.example.com".to_string()])
        );

        let mut reopened = reopened;
        reopened.set_allowlist_override("dsh", None);
        assert_eq!(reopened.allowlist_override("dsh"), None);
        let _ = fs::remove_file(&path);
    }

    #[test]
    fn 审计最多保留五百条且新的在前() {
        let path = temp_file();
        let mut store = ProxyStore::open(&path);
        for index in 0..510 {
            store.record(ProxyAuditEntry {
                time: index,
                plugin_id: "p".into(),
                method: "GET".into(),
                url: "https://a".into(),
                status: 200,
                ok: true,
                error: None,
            });
        }
        let records = store.records(1000);
        assert_eq!(records.len(), 500);
        assert_eq!(records[0].time, 509);
        assert_eq!(records.last().unwrap().time, 10);
        let _ = fs::remove_file(&path);
    }
}
