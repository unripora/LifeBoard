//! 皮肤注册的纯状态机：原生注册在途、持有句柄和移除确认分别记账。
//!
//! 只有「原生注册已结束且不再持有句柄」才算清理完成。逻辑会话退休不能改变
//! 原生状态，移除失败也不能丢句柄；这样重试与晚到回调都不能绕过导航门。

use std::collections::HashMap;
use std::sync::{Condvar, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

const MAX_SESSIONS: usize = 8;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Status {
    Registering,
    Active,
    CleanupPending,
    Cleared,
    Failed,
}

#[derive(Debug)]
struct Session {
    registration_pending: bool,
    handler_id: Option<String>,
    retired: bool,
    removal_failed: bool,
    /// 注册落在哪个窗口；移除必须回到同一个窗口（主窗口 / surface 独立窗口）。
    window: String,
}

impl Session {
    fn new(window: &str) -> Self {
        Self {
            registration_pending: true,
            handler_id: None,
            retired: false,
            removal_failed: false,
            window: window.to_string(),
        }
    }

    fn clean(&self) -> bool {
        !self.registration_pending && self.handler_id.is_none()
    }

    fn status(&self) -> Status {
        if self.clean() {
            Status::Cleared
        } else if self.removal_failed {
            Status::Failed
        } else if self.retired {
            Status::CleanupPending
        } else if self.registration_pending {
            Status::Registering
        } else {
            Status::Active
        }
    }
}

#[derive(Default)]
struct State {
    sessions: HashMap<String, Session>,
    order: Vec<String>,
}

#[derive(Default)]
pub(super) struct Sessions {
    state: Mutex<State>,
    changed: Condvar,
}

static SESSIONS: OnceLock<Sessions> = OnceLock::new();

pub(super) fn sessions() -> &'static Sessions {
    SESSIONS.get_or_init(Sessions::default)
}

impl Sessions {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|error| error.into_inner())
    }

    pub(super) fn insert(&self, id: &str, window: &str) -> bool {
        let mut state = self.lock();
        if state.sessions.contains_key(id) {
            return false;
        }
        if state.sessions.len() >= MAX_SESSIONS {
            let removable = state.order.iter().find(|key| {
                state.sessions.get(*key).map(Session::clean).unwrap_or(true)
            }).cloned();
            let Some(key) = removable else { return false };
            state.sessions.remove(&key);
            state.order.retain(|item| item != &key);
        }
        state.sessions.insert(id.to_string(), Session::new(window));
        state.order.push(id.to_string());
        true
    }

    /// 会话注册所在的窗口；到场清理时用它判断该回到哪个窗口移除脚本。
    pub(super) fn window(&self, id: &str) -> Option<String> {
        self.lock().sessions.get(id).map(|session| session.window.clone())
    }

    /// 某窗口下的全部会话 id（关闭该窗口时按窗口清理，不影响另一个窗口）。
    pub(super) fn ids_in_window(&self, window: &str) -> Vec<String> {
        let state = self.lock();
        state
            .order
            .iter()
            .filter(|id| {
                state
                    .sessions
                    .get(*id)
                    .map(|session| session.window == window)
                    .unwrap_or(false)
            })
            .cloned()
            .collect()
    }

    /// 窗口已销毁时直接丢弃该窗口的会话记录：注册脚本随 WebView2 一起没了，
    /// 不用再回窗口移除（那时窗口已不存在）。
    pub(super) fn drop_window(&self, window: &str) {
        let mut state = self.lock();
        let keep: Vec<String> = state
            .order
            .iter()
            .filter(|id| {
                state
                    .sessions
                    .get(*id)
                    .map(|session| session.window != window)
                    .unwrap_or(true)
            })
            .cloned()
            .collect();
        state.order = keep;
        state.sessions.retain(|_, session| session.window != window);
    }

    pub(super) fn status(&self, id: &str) -> Option<Status> {
        self.lock().sessions.get(id).map(Session::status)
    }

    pub(super) fn clean(&self, id: &str) -> bool {
        self.lock().sessions.get(id).map(Session::clean).unwrap_or(true)
    }

    /// 换页面时退休旧会话，但不把原生注册在途或尚未移除的句柄写成已清理。
    pub(super) fn retire_except(&self, keep: &str) -> Vec<String> {
        let mut state = self.lock();
        let mut ids = Vec::new();
        for (id, session) in &mut state.sessions {
            if id != keep {
                session.retired = true;
                ids.push(id.clone());
            }
        }
        ids
    }

    pub(super) fn retire(&self, id: &str) {
        if let Some(session) = self.lock().sessions.get_mut(id) {
            session.retired = true;
        }
    }

    /// 指定 clear 只退休目标；此前已退休但没清完的会话也要一起确认。
    /// 旧 clear 不会退休后来激活的新会话，未知 id 也不能掩盖旧注册仍在途。
    pub(super) fn clear_targets(&self, id: &str) -> Vec<String> {
        let mut state = self.lock();
        let mut ids = Vec::new();
        for (key, session) in &mut state.sessions {
            if id.is_empty() || key == id || session.retired {
                session.retired = true;
                ids.push(key.clone());
            }
        }
        ids
    }

    /// 完成回调先保存句柄，再决定是否异步移除；返回 true 表示不能激活。
    pub(super) fn registered(&self, id: &str, handler: &str, window: &str) -> bool {
        let retired = {
            let mut state = self.lock();
            match state.sessions.get_mut(id) {
                Some(session) => {
                    session.registration_pending = false;
                    session.handler_id = Some(handler.to_string());
                    session.retired
                }
                None => {
                    // 正常流程不会淘汰在途会话；仍保守记住无主句柄，移除失败后也可重试。
                    state.sessions.insert(id.to_string(), Session {
                        registration_pending: false,
                        handler_id: Some(handler.to_string()),
                        retired: true,
                        removal_failed: false,
                        window: window.to_string(),
                    });
                    state.order.push(id.to_string());
                    true
                }
            }
        };
        self.changed.notify_all();
        retired
    }

    /// 只有原生明确报告注册失败才结束在途状态；200ms 预算到期不能调用它。
    pub(super) fn registration_failed(&self, id: &str) {
        if let Some(session) = self.lock().sessions.get_mut(id) {
            session.registration_pending = false;
        }
        self.changed.notify_all();
    }

    /// 等原生注册回调，而不是等逻辑 Status 改变。超时不修改任何原生事实。
    pub(super) fn wait_for_handler(&self, id: &str, timeout: Duration) -> Option<String> {
        let mut state = self.lock();
        let deadline = Instant::now() + timeout;
        loop {
            let session = state.sessions.get(id)?;
            if let Some(handler) = &session.handler_id {
                return Some(handler.clone());
            }
            if !session.registration_pending {
                return None;
            }
            let now = Instant::now();
            if now >= deadline {
                return None;
            }
            let (next, _) = self.changed.wait_timeout(state, deadline - now)
                .unwrap_or_else(|error| error.into_inner());
            state = next;
        }
    }

    /// 移除失败或超时保留原句柄供下次重试；不能以「请求已发出」冒充完成。
    pub(super) fn removed(&self, id: &str, handler: &str, succeeded: bool) {
        if let Some(session) = self.lock().sessions.get_mut(id) {
            if session.handler_id.as_deref() == Some(handler) {
                session.retired = true;
                session.removal_failed = !succeeded;
                if succeeded {
                    session.handler_id = None;
                }
            }
        }
        self.changed.notify_all();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 激活预算超时后clear仍等待原生结果() {
        let sessions = Sessions::default();
        assert!(sessions.insert("page", "main"));
        sessions.retire("page");
        assert_eq!(sessions.clear_targets("page"), ["page"]);
        assert_eq!(sessions.wait_for_handler("page", Duration::ZERO), None);
        assert_eq!(sessions.status("page"), Some(Status::CleanupPending));
        assert!(!sessions.clean("page"));
        assert!(sessions.registered("page", "late-handler", "main"));
        assert!(!sessions.clean("page"));
        sessions.removed("page", "late-handler", true);
        assert!(sessions.clean("page"));
    }

    #[test]
    fn 真正注册失败可以结束清理而不会永久阻塞() {
        let sessions = Sessions::default();
        sessions.insert("page", "main");
        sessions.retire("page");
        sessions.registration_failed("page");
        assert_eq!(sessions.wait_for_handler("page", Duration::ZERO), None);
        assert_eq!(sessions.status("page"), Some(Status::Cleared));
        assert!(sessions.clean("page"));
    }

    #[test]
    fn 原生移除失败保留句柄且重试成功后才清理() {
        let sessions = Sessions::default();
        sessions.insert("page", "main");
        assert!(!sessions.registered("page", "handler", "main"));
        assert_eq!(sessions.status("page"), Some(Status::Active));
        sessions.retire("page");
        sessions.removed("page", "handler", false);
        assert_eq!(sessions.status("page"), Some(Status::Failed));
        assert!(!sessions.clean("page"));
        assert_eq!(sessions.wait_for_handler("page", Duration::ZERO).as_deref(), Some("handler"));
        sessions.removed("page", "handler", true);
        assert_eq!(sessions.status("page"), Some(Status::Cleared));
    }

    #[test]
    fn 新页面清理未知id也不能忽略其他待清理注册() {
        let sessions = Sessions::default();
        sessions.insert("old", "main");
        assert_eq!(sessions.retire_except("new"), ["old"]);
        assert_eq!(sessions.clear_targets("new"), ["old"]);
        assert!(!sessions.clean("old"));
        sessions.registered("old", "late", "main");
        sessions.removed("old", "late", true);
        assert!(sessions.clean("old"));
    }

    #[test]
    fn 旧clear不能退休新的有效会话() {
        let sessions = Sessions::default();
        sessions.insert("old", "main");
        sessions.registration_failed("old");
        sessions.insert("new", "main");
        sessions.registered("new", "new-handler", "main");
        sessions.clear_targets("old");
        assert_eq!(sessions.status("new"), Some(Status::Active));
    }

    #[test]
    fn 注册刚完成时发生超时也必须先移除才能导航() {
        let sessions = Sessions::default();
        sessions.insert("page", "main");
        assert!(!sessions.registered("page", "handler", "main"));
        sessions.retire("page");
        assert_eq!(sessions.status("page"), Some(Status::CleanupPending));
        assert_eq!(sessions.wait_for_handler("page", Duration::ZERO).as_deref(), Some("handler"));
        assert!(!sessions.clean("page"));
    }

    #[test]
    fn 表满时不能淘汰在途或移除失败的注册() {
        let sessions = Sessions::default();
        for index in 0..MAX_SESSIONS {
            let id = index.to_string();
            sessions.insert(&id, "main");
            sessions.retire(&id);
        }
        sessions.registered("0", "handler", "main");
        sessions.removed("0", "handler", false);
        assert!(!sessions.insert("overflow", "main"));
        sessions.removed("0", "handler", true);
        assert!(sessions.insert("next", "main"));
        assert_eq!(sessions.status("0"), None);
        assert_eq!(sessions.status("1"), Some(Status::CleanupPending));
    }

    #[test]
    fn 退休后等待句柄必须由原生完成回调唤醒() {
        let sessions = std::sync::Arc::new(Sessions::default());
        sessions.insert("page", "main");
        sessions.retire("page");
        let waiting = sessions.clone();
        let (tx, rx) = std::sync::mpsc::channel();
        let thread = std::thread::spawn(move || {
            tx.send(waiting.wait_for_handler("page", Duration::from_secs(1))).unwrap();
        });
        assert_eq!(rx.recv_timeout(Duration::from_millis(20)), Err(std::sync::mpsc::RecvTimeoutError::Timeout));
        assert!(sessions.registered("page", "handler", "main"));
        assert_eq!(rx.recv_timeout(Duration::from_secs(1)).unwrap().as_deref(), Some("handler"));
        thread.join().unwrap();
        assert!(!sessions.clean("page"));
    }

    #[test]
    fn 无主或退休注册的回调都不能复活会话() {
        let sessions = Sessions::default();
        assert!(sessions.registered("unknown", "orphan", "main"));
        sessions.insert("page", "main");
        sessions.retire("page");
        assert!(sessions.registered("page", "handler", "main"));
        assert_eq!(sessions.status("page"), Some(Status::CleanupPending));
    }
}
