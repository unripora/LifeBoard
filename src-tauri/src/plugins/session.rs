//! 插件会话（实现核心 `PluginSessions`）。
//!
//! 详情页里的 `{binding:"session:<key>:*"}` 需要宿主把会话状态求值成静态值，
//! 而会话本身由宿主在后台驱动：
//!
//! ```text
//! plugin.detail 发现绑定 → ensure(key) → 后台线程调插件 sessionStart
//! 插件持续 ctx.session.emit(JSON) → emit() 折成快照 → 下一次 detail 读出
//! ```
//!
//! `ensure` 只投递不等待：插件启动会话要发网络请求（列会话、订阅），
//! 阻塞桥调用会让详情页又变成十几秒。

use super::PluginRegistry;
use lifeboard_core::platform::plugin::{PluginSessions, SessionMessage, SessionSnapshot};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, Weak};

/// 单条会话的展示状态。
#[derive(Default)]
struct SessionState {
    status: String,
    input_enabled: bool,
    messages: Vec<SessionMessage>,
    /// 消息自增序号，用来生成稳定 id（React key / 分组）
    seq: u64,
    /// 轮次：USER 消息开启新一轮
    turn: u64,
}

/// 会话中心：每插件一条活动会话，按 key 保留历史展示状态。
pub struct SessionHub {
    registry: Weak<PluginRegistry>,
    /// key = `plugin_id|session_key`
    states: Mutex<HashMap<String, SessionState>>,
    /// plugin_id → 当前活动 session_key
    active: Mutex<HashMap<String, String>>,
    /// 启动中的 `plugin_id|session_key`，避免并发重复起会话
    starting: Mutex<HashSet<String>>,
    /// 自身的弱引用：后台线程完成后要回写 `starting`
    me: Mutex<Weak<SessionHub>>,
}

fn state_key(plugin_id: &str, key: &str) -> String {
    format!("{plugin_id}|{key}")
}

impl SessionHub {
    pub fn new(registry: Weak<PluginRegistry>) -> Arc<Self> {
        let hub = Arc::new(Self {
            registry,
            states: Mutex::new(HashMap::new()),
            active: Mutex::new(HashMap::new()),
            starting: Mutex::new(HashSet::new()),
            me: Mutex::new(Weak::new()),
        });
        if let Ok(mut slot) = hub.me.lock() {
            *slot = Arc::downgrade(&hub);
        }
        hub
    }

    /// 插件通过 `ctx.session.emit` 推来的一帧。
    pub fn emit(&self, plugin_id: &str, payload: &str) {
        let Some(key) = self
            .active
            .lock()
            .ok()
            .and_then(|active| active.get(plugin_id).cloned())
        else {
            return;
        };
        let Ok(value) = serde_json::from_str::<Value>(payload) else {
            return;
        };
        let mut states = match self.states.lock() {
            Ok(states) => states,
            Err(error) => error.into_inner(),
        };
        let state = states.entry(state_key(plugin_id, &key)).or_default();
        apply_event(state, &value);
    }

    fn spawn_start(&self, plugin_id: &str, key: &str) {
        let Some(registry) = self.registry.upgrade() else {
            return;
        };
        let me = self.me.lock().map(|slot| slot.clone()).unwrap_or_default();
        let plugin = plugin_id.to_string();
        let session_key = key.to_string();
        let marker = state_key(plugin_id, key);
        std::thread::spawn(move || {
            if let Ok(worker) = registry.worker_for(&plugin) {
                // 切会话时先关旧订阅；插件对重复 stop 是幂等的
                let _ = worker.call("sessionStop", "[]");
                let args = serde_json::json!([{ "sessionKey": session_key }]).to_string();
                let _ = worker.call("sessionStart", &args);
            }
            if let Some(hub) = me.upgrade() {
                if let Ok(mut starting) = hub.starting.lock() {
                    starting.remove(&marker);
                }
            }
        });
    }
}

impl PluginSessions for SessionHub {
    fn ensure(&self, plugin_id: &str, key: &str) {
        let already = self
            .active
            .lock()
            .map(|active| active.get(plugin_id).map(|item| item == key).unwrap_or(false))
            .unwrap_or(false);
        if already {
            return;
        }
        let marker = state_key(plugin_id, key);
        {
            let Ok(mut starting) = self.starting.lock() else {
                return;
            };
            if !starting.insert(marker) {
                return;
            }
        }
        if let Ok(mut active) = self.active.lock() {
            active.insert(plugin_id.to_string(), key.to_string());
        }
        {
            let mut states = match self.states.lock() {
                Ok(states) => states,
                Err(error) => error.into_inner(),
            };
            let state = states.entry(state_key(plugin_id, key)).or_default();
            state.input_enabled = false;
            if state.status.is_empty() {
                state.status = "正在连接…".to_string();
            }
        }
        self.spawn_start(plugin_id, key);
    }

    fn snapshot(&self, plugin_id: &str, key: &str) -> Option<SessionSnapshot> {
        let states = self.states.lock().ok()?;
        let state = states.get(&state_key(plugin_id, key))?;
        Some(SessionSnapshot {
            status: state.status.clone(),
            input_enabled: state.input_enabled,
            messages: state.messages.clone(),
        })
    }

    fn stop(&self, plugin_id: &str) {
        if let Ok(mut active) = self.active.lock() {
            active.remove(plugin_id);
        }
        let Some(registry) = self.registry.upgrade() else {
            return;
        };
        let plugin = plugin_id.to_string();
        std::thread::spawn(move || {
            if let Ok(worker) = registry.worker_for(&plugin) {
                let _ = worker.call("sessionStop", "[]");
            }
        });
    }
}

/// 把一帧事件折进展示状态（Kotlin `PluginSessionController.apply` 的等价物）。
fn apply_event(state: &mut SessionState, value: &Value) {
    let kind = value.get("type").and_then(Value::as_str).unwrap_or("");
    match kind {
        "status" => {
            if let Some(text) = value.get("text").and_then(Value::as_str) {
                state.status = text.to_string();
            }
            if let Some(enabled) = value.get("inputEnabled").and_then(Value::as_bool) {
                state.input_enabled = enabled;
            }
        }
        "message" => {
            let role = role_name(value.get("role").and_then(Value::as_str).unwrap_or(""));
            // 权威消息到达：丢掉同角色的流式气泡
            if role == "ASSISTANT"
                && state
                    .messages
                    .last()
                    .map(|last| last.role == "ASSISTANT" && last.pending)
                    .unwrap_or(false)
            {
                state.messages.pop();
            }
            if role == "USER" {
                state.turn += 1;
            }
            state.seq += 1;
            let turn = state.turn.max(1);
            state.messages.push(SessionMessage {
                role,
                text: value.get("text").and_then(Value::as_str).unwrap_or("").to_string(),
                id: format!("m{}", state.seq),
                turn_id: format!("t{turn}"),
                time_label: None,
                pending: false,
                detail: value.get("detail").and_then(Value::as_str).unwrap_or("").to_string(),
            });
        }
        "delta" => {
            let text = value.get("text").and_then(Value::as_str).unwrap_or("");
            if text.is_empty() {
                return;
            }
            if let Some(last) = state.messages.last_mut() {
                if last.role == "ASSISTANT" && last.pending {
                    last.text.push_str(text);
                    return;
                }
            }
            state.seq += 1;
            let turn = state.turn.max(1);
            state.messages.push(SessionMessage {
                role: "ASSISTANT".to_string(),
                text: text.to_string(),
                id: format!("m{}", state.seq),
                turn_id: format!("t{turn}"),
                time_label: None,
                pending: true,
                detail: String::new(),
            });
        }
        "clear" => state.messages.clear(),
        "closed" => {
            state.status = value
                .get("reason")
                .and_then(Value::as_str)
                .unwrap_or("会话已结束")
                .to_string();
            state.input_enabled = false;
        }
        _ => {}
    }
}

fn role_name(raw: &str) -> String {
    match raw.to_ascii_lowercase().as_str() {
        "user" => "USER".to_string(),
        "assistant" => "ASSISTANT".to_string(),
        _ => "SYSTEM".to_string(),
    }
}
