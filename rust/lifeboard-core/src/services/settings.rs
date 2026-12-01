//! 设置读写与采集/读屏开关（Phase 5）。
//!
//! 对齐 Kotlin `SettingsService` + `SettingsExtraService`：业务层只依赖三个平台 trait，
//! 未装配时一律降级为「不支持」，不抛异常也不伪造成功。

use crate::platform::{CaptureBackend, CollectionBackend, RefreshInterval, SettingsStore};
use serde_json::{json, Value};

pub struct SettingsService<'a> {
    settings: Option<&'a dyn SettingsStore>,
    collection: Option<&'a dyn CollectionBackend>,
    capture: Option<&'a dyn CaptureBackend>,
}

impl<'a> SettingsService<'a> {
    pub fn new(
        settings: Option<&'a dyn SettingsStore>,
        collection: Option<&'a dyn CollectionBackend>,
        capture: Option<&'a dyn CaptureBackend>,
    ) -> Self {
        Self { settings, collection, capture }
    }

    /// 未设置过的键返回 `None`，与「设过空串」区分。
    pub fn get(&self, key: &str) -> Option<String> {
        let store = self.settings?;
        store.contains(key).then(|| store.get(key))
    }

    pub fn set(&self, key: &str, value: &str) -> Result<(), String> {
        let store = self
            .settings
            .ok_or_else(|| "设置存储未装配".to_string())?;
        store.put(key, value);
        Ok(())
    }

    /// `settings.collection`：平台不支持时只给 `OFF` 与空选项。
    pub fn collection_settings(&self) -> Value {
        let backend = self.collection;
        let supported = backend.map(|item| item.supports_auto_refresh()).unwrap_or(false);
        let interval = backend
            .map(|item| item.current_interval())
            .unwrap_or(RefreshInterval::Off);
        let options: Vec<Value> = if supported {
            RefreshInterval::ALL
                .into_iter()
                .map(|item| json!({ "name": item.name(), "label": item.label() }))
                .collect()
        } else {
            Vec::new()
        };
        json!({
            "interval": interval.name(),
            "supportsAutoRefresh": supported,
            "options": options,
        })
    }

    /// 未知枚举名与平台不支持都返回 `false`，不静默回退默认值。
    pub fn set_collection_interval(&self, interval: &str) -> bool {
        let Some(backend) = self.collection else {
            return false;
        };
        if !backend.supports_auto_refresh() {
            return false;
        }
        let Some(option) = RefreshInterval::from_name(interval) else {
            return false;
        };
        backend.set_interval(option);
        true
    }

    /// `settings.capture`：不可用时给「暂停」默认值，与 Kotlin 一致。
    pub fn capture_settings(&self) -> Value {
        let available = self.capture.map(|item| item.available()).unwrap_or(false);
        let pause = if available {
            self.capture.map(|item| item.pause_on_screen_off()).unwrap_or(true)
        } else {
            true
        };
        json!({ "available": available, "pauseOnScreenOff": pause })
    }

    /// 没有读屏能力的宿主直接拒绝。
    pub fn set_pause_on_screen_off(&self, value: bool) -> bool {
        let Some(backend) = self.capture else {
            return false;
        };
        if !backend.available() {
            return false;
        }
        backend.set_pause_on_screen_off(value);
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    #[derive(Default)]
    struct MemorySettings(Mutex<std::collections::BTreeMap<String, String>>);

    impl SettingsStore for MemorySettings {
        fn contains(&self, key: &str) -> bool {
            self.0.lock().unwrap().contains_key(key)
        }
        fn get(&self, key: &str) -> String {
            self.0.lock().unwrap().get(key).cloned().unwrap_or_default()
        }
        fn put(&self, key: &str, value: &str) {
            self.0.lock().unwrap().insert(key.to_string(), value.to_string());
        }
    }

    struct FakeCollection(Mutex<RefreshInterval>);

    impl CollectionBackend for FakeCollection {
        fn supports_auto_refresh(&self) -> bool {
            true
        }
        fn current_interval(&self) -> RefreshInterval {
            *self.0.lock().unwrap()
        }
        fn set_interval(&self, interval: RefreshInterval) {
            *self.0.lock().unwrap() = interval;
        }
    }

    struct FakeCapture(bool);

    impl CaptureBackend for FakeCapture {
        fn available(&self) -> bool {
            true
        }
        fn pause_on_screen_off(&self) -> bool {
            self.0
        }
        fn set_pause_on_screen_off(&self, _value: bool) {}
    }

    #[test]
    fn 未装配时全部降级不报错() {
        let service = SettingsService::new(None, None, None);
        assert_eq!(service.get("theme_mode"), None);
        assert!(service.set("theme_mode", "DARK").is_err());
        assert_eq!(service.collection_settings()["supportsAutoRefresh"], false);
        assert_eq!(service.collection_settings()["interval"], "OFF");
        assert!(!service.set_collection_interval("DAILY"));
        assert_eq!(service.capture_settings()["available"], false);
        assert_eq!(service.capture_settings()["pauseOnScreenOff"], true);
        assert!(!service.set_pause_on_screen_off(false));
    }

    #[test]
    fn 设置读写区分未设置与空串() {
        let store = MemorySettings::default();
        let service = SettingsService::new(Some(&store), None, None);
        assert_eq!(service.get("theme_mode"), None);
        service.set("theme_mode", "").unwrap();
        assert_eq!(service.get("theme_mode").as_deref(), Some(""));
        service.set("theme_mode", "DARK").unwrap();
        assert_eq!(service.get("theme_mode").as_deref(), Some("DARK"));
    }

    #[test]
    fn 采集周期拒绝未知枚举名() {
        let collection = FakeCollection(Mutex::new(RefreshInterval::Daily));
        let service = SettingsService::new(None, Some(&collection), None);
        assert_eq!(service.collection_settings()["interval"], "DAILY");
        assert_eq!(service.collection_settings()["options"].as_array().unwrap().len(), 6);
        assert!(!service.set_collection_interval("EVERY_MINUTE"));
        assert_eq!(collection.current_interval(), RefreshInterval::Daily);
        assert!(service.set_collection_interval("MIN_30"));
        assert_eq!(collection.current_interval(), RefreshInterval::Min30);
    }

    #[test]
    fn 读屏开关仅在可用时生效() {
        let capture = FakeCapture(false);
        let service = SettingsService::new(None, None, Some(&capture));
        assert_eq!(service.capture_settings()["available"], true);
        assert_eq!(service.capture_settings()["pauseOnScreenOff"], false);
        assert!(service.set_pause_on_screen_off(true));
    }
}
