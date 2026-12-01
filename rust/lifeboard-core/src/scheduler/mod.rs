//! 定时与自动刷新调度（Phase 3.4）。
//!
//! 这一层只负责「有哪些作业、什么时候到期」的纯逻辑：
//! - 一次性任务（例如某次打卡提醒）到点后移除；
//! - 周期任务（例如自动刷新采集）按固定节拍推进，进程休眠造成的迟到不会让它漂移；
//! - 同一 `tag` 覆盖旧值，避免重复闹钟；
//! - 由宿主调用 [`SchedulerService::take_due`] 取走到点任务并执行。
//!
//! 真正把「到点」变成系统唤醒由各端 `platform::Scheduler` 实现完成：
//! 桌面用核心内定时器，Android 仍必须用 AlarmManager/WorkManager 兜住进程被杀。

use std::collections::BTreeMap;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

/// 默认最多同时登记的作业数；防止调用方泄漏 tag 导致无限增长。
pub const DEFAULT_MAX_JOBS: usize = 1000;

/// 一条被登记的作业。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScheduledJob {
    pub tag: String,
    pub at_epoch_ms: i64,
    /// `None` 表示一次性；`Some(ms)` 表示周期任务，节拍固定
    pub interval_ms: Option<i64>,
}

/// 作业队列。
pub struct SchedulerService {
    jobs: Mutex<BTreeMap<String, ScheduledJob>>,
    max_jobs: usize,
}

impl Default for SchedulerService {
    fn default() -> Self {
        Self::new(DEFAULT_MAX_JOBS)
    }
}

impl SchedulerService {
    pub fn new(max_jobs: usize) -> Self {
        Self {
            jobs: Mutex::new(BTreeMap::new()),
            max_jobs: max_jobs.max(1),
        }
    }

    /// 登记一次性任务；同一 tag 直接覆盖。
    pub fn schedule_at(&self, tag: impl Into<String>, at_epoch_ms: i64) -> Result<(), String> {
        self.insert(ScheduledJob { tag: tag.into(), at_epoch_ms, interval_ms: None })
    }

    /// 登记周期任务；`interval_ms` 必须为正。
    pub fn schedule_every(
        &self,
        tag: impl Into<String>,
        at_epoch_ms: i64,
        interval_ms: i64,
    ) -> Result<(), String> {
        if interval_ms <= 0 {
            return Err("周期任务的间隔必须为正数".to_string());
        }
        self.insert(ScheduledJob {
            tag: tag.into(),
            at_epoch_ms,
            interval_ms: Some(interval_ms),
        })
    }

    fn insert(&self, job: ScheduledJob) -> Result<(), String> {
        let mut jobs = self.lock();
        if !jobs.contains_key(&job.tag) && jobs.len() >= self.max_jobs {
            return Err(format!("定时任务数量已达上限（{}）", self.max_jobs));
        }
        jobs.insert(job.tag.clone(), job);
        Ok(())
    }

    /// 取消任务；返回是否确实存在。
    pub fn cancel(&self, tag: &str) -> bool {
        self.lock().remove(tag).is_some()
    }

    /// 当前登记的全部作业，按到期时间升序。
    pub fn pending(&self) -> Vec<ScheduledJob> {
        let mut jobs: Vec<ScheduledJob> = self.lock().values().cloned().collect();
        jobs.sort_by(|left, right| {
            left.at_epoch_ms
                .cmp(&right.at_epoch_ms)
                .then_with(|| left.tag.cmp(&right.tag))
        });
        jobs
    }

    /// 最早到期的一条（含未来任务）。
    pub fn next_due(&self) -> Option<ScheduledJob> {
        self.pending().into_iter().next()
    }

    /// 取走 `now` 及之前到期的任务 tag（按到期时间升序）。
    ///
    /// - 一次性任务：取出即删除；
    /// - 周期任务：按 `interval` 固定节拍推进到 `now` 之后，不累积补发。
    ///   多次错过只回一条——补发历史刷新没有业务意义，反而会造成瞬时风暴。
    pub fn take_due(&self, now_epoch_ms: i64) -> Vec<String> {
        let mut jobs = self.lock();
        let mut due: Vec<(i64, String)> = jobs
            .values()
            .filter(|job| job.at_epoch_ms <= now_epoch_ms)
            .map(|job| (job.at_epoch_ms, job.tag.clone()))
            .collect();
        due.sort();

        let mut fired = Vec::with_capacity(due.len());
        for (_at, tag) in due {
            if let Some(job) = jobs.get_mut(&tag) {
                match job.interval_ms {
                    Some(interval) => {
                        let step = interval.max(1);
                        let mut next = job.at_epoch_ms + step;
                        while next <= now_epoch_ms {
                            next += step;
                        }
                        job.at_epoch_ms = next;
                    }
                    None => {
                        jobs.remove(&tag);
                    }
                }
            }
            fired.push(tag);
        }
        fired
    }

    pub fn len(&self) -> usize {
        self.lock().len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, BTreeMap<String, ScheduledJob>> {
        // 只要没有线程在持锁时 panic，这里不会 Poisoning；
        // 即使发生，也恢复内部数据继续用——定时任务丢失比进程崩溃更容易排查
        self.jobs.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

/// 当前时间（epoch 毫秒）。
pub fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 同一标签覆盖旧任务并保持到期顺序() {
        let scheduler = SchedulerService::default();
        scheduler.schedule_at("b", 200).unwrap();
        scheduler.schedule_at("a", 300).unwrap();
        scheduler.schedule_at("b", 100).unwrap();

        let pending = scheduler.pending();
        assert_eq!(pending.len(), 2);
        assert_eq!(pending[0].tag, "b");
        assert_eq!(pending[0].at_epoch_ms, 100);
        assert_eq!(pending[1].tag, "a");
    }

    #[test]
    fn 一次性任务到点取出后删除() {
        let scheduler = SchedulerService::default();
        scheduler.schedule_at("once", 1_000).unwrap();

        assert!(scheduler.take_due(999).is_empty());
        assert_eq!(scheduler.take_due(1_000), vec!["once".to_string()]);
        assert!(scheduler.is_empty());
    }

    #[test]
    fn 周期任务按固定节拍推进且不补发历史() {
        let scheduler = SchedulerService::default();
        scheduler.schedule_every("refresh", 1_000, 500).unwrap();

        assert!(scheduler.take_due(900).is_empty());

        // 睡过头：只回一条，并把下一次推进到 now 之后
        assert_eq!(scheduler.take_due(3_700), vec!["refresh".to_string()]);
        let pending = scheduler.pending();
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].at_epoch_ms, 4_000);

        // 正常节拍依旧
        assert_eq!(scheduler.take_due(4_000), vec!["refresh".to_string()]);
        assert_eq!(scheduler.pending()[0].at_epoch_ms, 4_500);
    }

    #[test]
    fn 取消后不再触发() {
        let scheduler = SchedulerService::default();
        scheduler.schedule_at("remind", 10).unwrap();
        assert!(scheduler.cancel("remind"));
        assert!(!scheduler.cancel("remind"));
        assert!(scheduler.take_due(100).is_empty());
    }

    #[test]
    fn 周期必须为正数且容量有上限() {
        let scheduler = SchedulerService::new(2);
        assert!(scheduler.schedule_every("bad", 0, 0).is_err());
        scheduler.schedule_at("a", 1).unwrap();
        scheduler.schedule_at("b", 2).unwrap();
        assert!(scheduler.schedule_at("c", 3).is_err());
        // 覆盖已有 tag 不受容量限制
        assert!(scheduler.schedule_at("a", 9).is_ok());
    }

    #[test]
    fn 当前时间可用于默认调度() {
        let now = now_millis();
        assert!(now > 1_700_000_000_000);
    }
}
