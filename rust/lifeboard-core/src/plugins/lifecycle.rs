//! 插件生命周期与运行时租约（Phase 4.3）。
//!
//! 与 Kotlin `PluginLifecycle` / `PluginRuntimePolicy` / `PluginRuntimeManager` 同一语义：
//!
//! | 档位 | 加载时机 | 普通释放条件 |
//! |---|---|---|
//! | onDemand | 首次业务调用或租约申请 | 最后一个租约释放后空闲阈值到期 |
//! | sessionScoped | 首次业务调用或租约申请 | 最后一个租约释放后立即回收 |
//! | resident | 准入成功后预热 | 仅无租约时可因名额/预算降级 |
//!
//! 声明 `resident` 不等于获得名额：名额由 [`ResidentAdmission`] 授予，
//! 名额满时只降级**空闲**的常驻者，绝不抢占正在使用的实例。

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::rc::{Rc, Weak};

/// 生命周期档位。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PluginLifecycle {
    OnDemand,
    SessionScoped,
    Resident,
}

impl PluginLifecycle {
    /// 缺省档位：最保守，最少占用。
    pub const DEFAULT: PluginLifecycle = PluginLifecycle::OnDemand;

    /// 空闲阈值允许范围（秒）。
    pub const MIN_IDLE_SECONDS: u32 = 60;
    pub const MAX_IDLE_SECONDS: u32 = 3600;
    pub const DEFAULT_IDLE_SECONDS: u32 = 300;

    /// 解析 manifest 的 `lifecycle`；缺省合法，非法值返回 `None`（由加载器明确拒载）。
    pub fn parse(raw: Option<&str>) -> Option<Self> {
        let text = raw.unwrap_or("").trim();
        if text.is_empty() {
            return Some(Self::DEFAULT);
        }
        match text.to_lowercase().as_str() {
            "ondemand" => Some(Self::OnDemand),
            "sessionscoped" => Some(Self::SessionScoped),
            "resident" => Some(Self::Resident),
            _ => None,
        }
    }
}

/// 某个插件在当前宿主上的生效策略。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PluginRuntimePolicy {
    pub declared: PluginLifecycle,
    pub effective: PluginLifecycle,
    pub idle_timeout_sec: u32,
    /// 生效策略与声明不一致时的可展示原因。
    pub degrade_reason: Option<String>,
}

impl PluginRuntimePolicy {
    pub fn of(
        declared: PluginLifecycle,
        idle_timeout_sec: Option<u32>,
        effective: PluginLifecycle,
        degrade_reason: Option<String>,
    ) -> Self {
        let idle = idle_timeout_sec
            .unwrap_or(PluginLifecycle::DEFAULT_IDLE_SECONDS)
            .clamp(
                PluginLifecycle::MIN_IDLE_SECONDS,
                PluginLifecycle::MAX_IDLE_SECONDS,
            );
        Self {
            declared,
            effective,
            idle_timeout_sec: idle,
            degrade_reason,
        }
    }

    /// 与声明一致的策略。
    pub fn declared(declared: PluginLifecycle) -> Self {
        Self::of(declared, None, declared, None)
    }

    pub fn degraded(&self) -> bool {
        self.declared != self.effective
    }
}

/// 常驻准入：名额授予与降级。
pub struct ResidentAdmission {
    capacity: usize,
    grants: HashSet<String>,
}

impl ResidentAdmission {
    pub fn new(capacity: usize) -> Self {
        Self {
            capacity,
            grants: HashSet::new(),
        }
    }

    pub fn capacity(&self) -> usize {
        self.capacity
    }

    pub fn set_capacity(&mut self, capacity: usize) {
        // 调小不立刻关闭实例，只影响后续准入
        self.capacity = capacity;
    }

    pub fn granted(&self) -> Vec<String> {
        self.grants.iter().cloned().collect()
    }

    /// 计算生效策略。
    ///
    /// - 非 resident：原样返回
    /// - resident 且已获准 / 名额未满：授予常驻
    /// - 名额已满：降级一个**空闲**的常驻者；全都忙则本次按需运行并给出原因
    pub fn resolve<T>(
        &mut self,
        plugin_id: &str,
        declared: PluginRuntimePolicy,
        manager: &RuntimeManager<T>,
    ) -> PluginRuntimePolicy {
        if declared.declared != PluginLifecycle::Resident {
            self.grants.remove(plugin_id);
            return declared;
        }
        if self.grants.contains(plugin_id) {
            return PluginRuntimePolicy::of(
                PluginLifecycle::Resident,
                Some(declared.idle_timeout_sec),
                PluginLifecycle::Resident,
                None,
            );
        }
        if self.grants.len() < self.capacity {
            self.grants.insert(plugin_id.to_string());
            return PluginRuntimePolicy::of(
                PluginLifecycle::Resident,
                Some(declared.idle_timeout_sec),
                PluginLifecycle::Resident,
                None,
            );
        }
        let victim = manager
            .resident_idle_lru()
            .filter(|key| key != plugin_id && self.grants.contains(key));
        if let Some(victim) = victim {
            self.grants.remove(&victim);
            manager.update_policy(
                &victim,
                PluginRuntimePolicy::of(
                    PluginLifecycle::Resident,
                    None,
                    PluginLifecycle::OnDemand,
                    Some("常驻名额已满，该插件已改为按需加载".to_string()),
                ),
            );
            self.grants.insert(plugin_id.to_string());
            return PluginRuntimePolicy::of(
                PluginLifecycle::Resident,
                Some(declared.idle_timeout_sec),
                PluginLifecycle::Resident,
                None,
            );
        }
        PluginRuntimePolicy::of(
            PluginLifecycle::Resident,
            Some(declared.idle_timeout_sec),
            PluginLifecycle::OnDemand,
            Some(format!(
                "常驻名额已满（{} 个均在使用中），本插件暂时按需加载",
                self.capacity
            )),
        )
    }
}

struct Slot<T> {
    runtime: Option<T>,
    generation: u64,
    leases: usize,
    last_used_ms: i64,
    policy: PluginRuntimePolicy,
    revocable: bool,
    creating: bool,
    closing: bool,
}

struct Inner<T> {
    slots: HashMap<String, Slot<T>>,
    next_generation: u64,
    now_ms: Rc<dyn Fn() -> i64>,
}

/// 申请结果。
pub enum AcquireResult<T> {
    Ready(Lease<T>),
    Unavailable(String),
}

/// 运行时租约管理器。
///
/// `create` / `close` 在锁外执行（本实现用 `RefCell`，创建期间不持借用），
/// 避免插件初始化把全局簿记卡住。
pub struct RuntimeManager<T> {
    inner: Rc<RefCell<Inner<T>>>,
    create: Rc<dyn Fn(&str) -> Result<T, String>>,
    close: Rc<dyn Fn(&T)>,
    now_ms: Rc<dyn Fn() -> i64>,
    auto_evict_enabled: bool,
}

impl<T> RuntimeManager<T> {
    pub fn new(
        create: impl Fn(&str) -> Result<T, String> + 'static,
        close: impl Fn(&T) + 'static,
        now_ms: impl Fn() -> i64 + 'static,
    ) -> Self {
        let now_ms: Rc<dyn Fn() -> i64> = Rc::new(now_ms);
        Self {
            inner: Rc::new(RefCell::new(Inner {
                slots: HashMap::new(),
                next_generation: 0,
                now_ms: now_ms.clone(),
            })),
            create: Rc::new(create),
            close: Rc::new(close),
            now_ms,
            auto_evict_enabled: false,
        }
    }

    pub fn set_auto_evict(&mut self, enabled: bool) {
        self.auto_evict_enabled = enabled;
    }

    pub fn acquire(
        &self,
        key: &str,
        policy: PluginRuntimePolicy,
        revocable: bool,
    ) -> AcquireResult<T> {
        {
            let mut inner = self.inner.borrow_mut();
            let slot = inner.slots.entry(key.to_string()).or_insert_with(|| Slot {
                runtime: None,
                generation: 0,
                leases: 0,
                last_used_ms: (self.now_ms)(),
                policy: policy.clone(),
                revocable,
                creating: false,
                closing: false,
            });
            slot.policy = policy;
            slot.revocable = revocable;
            if slot.closing {
                return AcquireResult::Unavailable("运行时正在关闭，请稍后重试".to_string());
            }
            if slot.runtime.is_some() {
                slot.leases += 1;
                slot.last_used_ms = (self.now_ms)();
                return AcquireResult::Ready(Lease {
                    inner: Rc::downgrade(&self.inner),
                    key: key.to_string(),
                    generation: slot.generation,
                    released: false,
                });
            }
            slot.creating = true;
        }

        let created = (self.create)(key);

        let mut inner = self.inner.borrow_mut();
        if !inner.slots.contains_key(key) {
            drop(inner);
            if let Ok(runtime) = created {
                (self.close)(&runtime);
            }
            return AcquireResult::Unavailable("插件实例已被撤销".to_string());
        }
        if let Some(slot) = inner.slots.get_mut(key) {
            slot.creating = false;
        }
        match created {
            Ok(runtime) => {
                inner.next_generation += 1;
                let generation = inner.next_generation;
                let slot = inner.slots.get_mut(key).expect("槽位仍存在");
                slot.runtime = Some(runtime);
                slot.generation = generation;
                slot.leases = 1;
                slot.last_used_ms = (self.now_ms)();
                AcquireResult::Ready(Lease {
                    inner: Rc::downgrade(&self.inner),
                    key: key.to_string(),
                    generation,
                    released: false,
                })
            }
            Err(error) => AcquireResult::Unavailable(format!("插件加载失败：{error}")),
        }
    }

    pub fn update_policy(&self, key: &str, policy: PluginRuntimePolicy) {
        if let Some(slot) = self.inner.borrow_mut().slots.get_mut(key) {
            slot.policy = policy;
        }
    }

    pub fn resident_keys(&self) -> Vec<String> {
        let inner = self.inner.borrow();
        let mut keys: Vec<String> = inner
            .slots
            .iter()
            .filter(|(_, slot)| {
                slot.runtime.is_some() && slot.policy.effective == PluginLifecycle::Resident
            })
            .map(|(key, _)| key.clone())
            .collect();
        keys.sort();
        keys
    }

    pub fn is_lease_free(&self, key: &str) -> bool {
        self.inner
            .borrow()
            .slots
            .get(key)
            .map(|slot| slot.leases == 0)
            .unwrap_or(true)
    }

    pub fn resident_idle_lru(&self) -> Option<String> {
        let inner = self.inner.borrow();
        inner
            .slots
            .iter()
            .filter(|(_, slot)| {
                slot.runtime.is_some()
                    && slot.leases == 0
                    && !slot.closing
                    && slot.policy.effective == PluginLifecycle::Resident
            })
            .min_by_key(|(_, slot)| slot.last_used_ms)
            .map(|(key, _)| key.clone())
    }

    pub fn least_recently_used_idle(&self) -> Option<String> {
        let inner = self.inner.borrow();
        inner
            .slots
            .iter()
            .filter(|(_, slot)| slot.runtime.is_some() && slot.leases == 0 && !slot.closing)
            .min_by_key(|(_, slot)| slot.last_used_ms)
            .map(|(key, _)| key.clone())
    }

    /// 按当前策略驱逐所有可回收且空闲超标的实例；返回实际关闭数。
    pub fn evict_idle(&self) -> usize {
        if !self.auto_evict_enabled {
            return 0;
        }
        let victims: Vec<String> = {
            let now = (self.now_ms)();
            let inner = self.inner.borrow();
            inner
                .slots
                .iter()
                .filter(|(_, slot)| eligible(slot, now))
                .map(|(key, _)| key.clone())
                .collect()
        };
        victims
            .into_iter()
            .filter(|key| self.close_if_idle(key))
            .count()
    }

    fn close_if_idle(&self, key: &str) -> bool {
        let runtime = {
            let now = (self.now_ms)();
            let mut inner = self.inner.borrow_mut();
            let Some(slot) = inner.slots.get_mut(key) else {
                return false;
            };
            if !self.auto_evict_enabled || !eligible(slot, now) {
                return false;
            }
            slot.closing = true;
            match slot.runtime.take() {
                Some(runtime) => runtime,
                None => {
                    slot.closing = false;
                    return false;
                }
            }
        };
        let ok = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| (self.close)(&runtime)))
            .is_ok();
        let mut inner = self.inner.borrow_mut();
        if let Some(slot) = inner.slots.get_mut(key) {
            slot.closing = false;
            if ok {
                slot.runtime = None;
            } else {
                // 关闭失败仍计作存活，不让新申请误以为资源已经释放
                slot.runtime = Some(runtime);
            }
        }
        ok
    }

    /// 强制停机：不受租约保护（撤权、卸载、清除数据或故障）。
    pub fn shutdown(&self, key: &str) -> bool {
        let runtime = {
            let mut inner = self.inner.borrow_mut();
            let Some(slot) = inner.slots.remove(key) else {
                return true;
            };
            if slot.closing {
                return true;
            }
            match slot.runtime {
                Some(runtime) => runtime,
                None => return true,
            }
        };
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| (self.close)(&runtime))).is_ok()
    }

    pub fn shutdown_all(&self) {
        let runtimes: Vec<T> = {
            let mut inner = self.inner.borrow_mut();
            let live = inner
                .slots
                .iter_mut()
                .filter_map(|(_, slot)| slot.runtime.take())
                .collect();
            inner.slots.clear();
            live
        };
        for runtime in runtimes {
            let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                (self.close)(&runtime)
            }));
        }
    }

    pub fn live_count(&self) -> usize {
        self.inner
            .borrow()
            .slots
            .values()
            .filter(|slot| slot.runtime.is_some())
            .count()
    }

    pub fn lease_count(&self, key: &str) -> usize {
        self.inner
            .borrow()
            .slots
            .get(key)
            .map(|slot| slot.leases)
            .unwrap_or(0)
    }
}

fn eligible<T>(slot: &Slot<T>, now: i64) -> bool {
    if slot.runtime.is_none() || slot.leases != 0 || slot.closing || !slot.revocable {
        return false;
    }
    match slot.policy.effective {
        PluginLifecycle::OnDemand => {
            now - slot.last_used_ms >= slot.policy.idle_timeout_sec as i64 * 1000
        }
        PluginLifecycle::SessionScoped => true,
        PluginLifecycle::Resident => false,
    }
}

/// 一台租约：代表「有一个使用方在持有某代际的实例」。
pub struct Lease<T> {
    inner: Weak<RefCell<Inner<T>>>,
    key: String,
    generation: u64,
    released: bool,
}

impl<T> Lease<T> {
    pub fn key(&self) -> &str {
        &self.key
    }

    pub fn generation(&self) -> u64 {
        self.generation
    }

    pub fn is_released(&self) -> bool {
        self.released
    }

    /// 在租约保护下访问实例；实例已被回收或代际已变时返回 `None`。
    pub fn with_runtime<R>(&self, block: impl FnOnce(&T) -> R) -> Option<R> {
        if self.released {
            return None;
        }
        let inner = self.inner.upgrade()?;
        let inner = inner.borrow();
        let slot = inner.slots.get(&self.key)?;
        if slot.generation != self.generation || slot.closing {
            return None;
        }
        slot.runtime.as_ref().map(block)
    }

    /// 归还租约；幂等。
    pub fn release(&mut self) {
        if self.released {
            return;
        }
        self.released = true;
        if let Some(inner) = self.inner.upgrade() {
            let mut inner = inner.borrow_mut();
            let now = (inner.now_ms)();
            if let Some(slot) = inner.slots.get_mut(&self.key) {
                if slot.generation == self.generation {
                    slot.leases = slot.leases.saturating_sub(1);
                    if slot.leases == 0 {
                        // 空闲计时从「最后一次使用结束」开始
                        slot.last_used_ms = now;
                    }
                }
            }
        }
    }
}

impl<T> Drop for Lease<T> {
    fn drop(&mut self) {
        // 忘记归还会让实例永远不被回收；析构时兜底，显式 release 后无副作用
        self.release();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    struct Harness {
        clock: Rc<Cell<i64>>,
        created: Rc<Cell<usize>>,
        closed: Rc<Cell<usize>>,
    }

    fn manager() -> (RuntimeManager<u32>, Harness) {
        let clock = Rc::new(Cell::new(1_000));
        let created = Rc::new(Cell::new(0));
        let closed = Rc::new(Cell::new(0));
        let clock_for_now = clock.clone();
        let created_for_create = created.clone();
        let closed_for_close = closed.clone();
        let manager = RuntimeManager::new(
            move |_key| {
                created_for_create.set(created_for_create.get() + 1);
                Ok(created_for_create.get() as u32)
            },
            move |_runtime| closed_for_close.set(closed_for_close.get() + 1),
            move || clock_for_now.get(),
        );
        (
            manager,
            Harness {
                clock,
                created,
                closed,
            },
        )
    }

    #[test]
    fn 解析生命周期档位与拒绝非法值() {
        assert_eq!(PluginLifecycle::parse(None), Some(PluginLifecycle::OnDemand));
        assert_eq!(
            PluginLifecycle::parse(Some(" SessionScoped ")),
            Some(PluginLifecycle::SessionScoped)
        );
        assert_eq!(PluginLifecycle::parse(Some("resident")), Some(PluginLifecycle::Resident));
        assert_eq!(PluginLifecycle::parse(Some("residentt")), None);
        let policy = PluginRuntimePolicy::of(
            PluginLifecycle::OnDemand,
            Some(1),
            PluginLifecycle::OnDemand,
            None,
        );
        assert_eq!(policy.idle_timeout_sec, PluginLifecycle::MIN_IDLE_SECONDS);
    }

    #[test]
    fn 租约保护下不会被空闲回收且释放后按阈值回收() {
        let (mut manager, harness) = manager();
        manager.set_auto_evict(true);
        let policy = PluginRuntimePolicy::of(
            PluginLifecycle::OnDemand,
            Some(60),
            PluginLifecycle::OnDemand,
            None,
        );
        let mut lease = match manager.acquire("a", policy.clone(), true) {
            AcquireResult::Ready(lease) => lease,
            AcquireResult::Unavailable(reason) => panic!("{reason}"),
        };
        assert_eq!(lease.with_runtime(|value| *value), Some(1));
        harness.clock.set(1_000_000);
        assert_eq!(manager.evict_idle(), 0, "有租约时不得回收");
        lease.release();
        // 归还时以当前时钟记录 lastUsed；再走 60 秒即满足按需回收阈值
        harness.clock.set(1_060_000);
        assert_eq!(manager.evict_idle(), 1);
        assert_eq!(harness.closed.get(), 1);
        assert_eq!(manager.live_count(), 0);
        // 旧租约不能再取到实例
        assert!(lease.with_runtime(|value| *value).is_none());
        // 再次申请会创建新实例（代际 +1）
        let lease2 = match manager.acquire("a", policy, true) {
            AcquireResult::Ready(lease) => lease,
            AcquireResult::Unavailable(reason) => panic!("{reason}"),
        };
        assert_eq!(harness.created.get(), 2);
        assert_eq!(lease2.generation(), 2);
    }

    #[test]
    fn 未显式声明生命周期的包不允许自动回收() {
        let (mut manager, harness) = manager();
        manager.set_auto_evict(true);
        let policy = PluginRuntimePolicy::of(
            PluginLifecycle::SessionScoped,
            None,
            PluginLifecycle::SessionScoped,
            None,
        );
        let lease = match manager.acquire("old", policy, false) {
            AcquireResult::Ready(lease) => lease,
            AcquireResult::Unavailable(reason) => panic!("{reason}"),
        };
        drop(lease);
        assert_eq!(manager.evict_idle(), 0);
        assert_eq!(harness.closed.get(), 0);
    }

    #[test]
    fn 常驻名额满时只降级空闲者() {
        let (manager, _harness) = manager();
        let mut admission = ResidentAdmission::new(1);
        let resident = PluginRuntimePolicy::declared(PluginLifecycle::Resident);
        let first = admission.resolve("a", resident.clone(), &manager);
        assert_eq!(first.effective, PluginLifecycle::Resident);

        let mut lease = match manager.acquire("a", first, true) {
            AcquireResult::Ready(lease) => lease,
            AcquireResult::Unavailable(reason) => panic!("{reason}"),
        };
        // a 正在使用：b 不能抢占
        let second = admission.resolve("b", resident.clone(), &manager);
        assert_eq!(second.effective, PluginLifecycle::OnDemand);
        assert!(second.degrade_reason.is_some());

        lease.release();
        // a 空闲后，b 获准常驻，a 被降级
        let third = admission.resolve("b", resident, &manager);
        assert_eq!(third.effective, PluginLifecycle::Resident);
        assert_eq!(admission.granted(), vec!["b".to_string()]);
    }
}
