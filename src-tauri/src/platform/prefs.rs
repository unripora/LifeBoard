//! 桌面设置存储：与 Kotlin `DesktopSettingsStore` 共用同一份 `java.util.prefs`。
//!
//! Kotlin 侧是 `Preferences.userRoot().node("com/lifeboard/desktop")`，在 Windows 上
//! 落在 `HKCU\Software\JavaSoft\Prefs\com\lifeboard\desktop`。`java.util.prefs`
//! 为了在大小写不敏感的注册表里保住大小写，对**键名和值**都做了转义：
//!
//! - 大写字母 → `/` + 字母（如 `STARRY_NIGHT` → `/S/T/A/R/R/Y_/N/I/G/H/T`）
//! - 斜杠 `/` → `//`
//!
//! 切换默认核心后必须逐字对齐：读错会把已信任插件当成未签名，写错会让旧版壳
//! 读不到设置。转义/反解与判定放在本文件并配单测，避免各处各写一份。

use lifeboard_core::platform::SettingsStore;

/// `Preferences.userRoot().node("com/lifeboard/desktop")` 对应的注册表路径。
const PREFS_PATH: &str = r"Software\JavaSoft\Prefs\com\lifeboard\desktop";

/// 按 `java.util.prefs` 的 Windows 规则转义。
pub fn encode(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len() + 8);
    for ch in raw.chars() {
        if ch == '/' {
            out.push_str("//");
        } else if ch.is_ascii_uppercase() {
            out.push('/');
            out.push(ch);
        } else {
            out.push(ch);
        }
    }
    out
}

/// `encode` 的逆过程：`/X` 取出 `X`（`//` 即字面 `/`）。
pub fn parse(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut chars = raw.chars();
    while let Some(ch) = chars.next() {
        if ch == '/' {
            if let Some(next) = chars.next() {
                out.push(next);
            }
        } else {
            out.push(ch);
        }
    }
    out
}

/// 注册表实现。内部加锁：`RegKey` 只保证 `Send`，`SettingsStore` 要求 `Sync`。
pub struct PrefsSettingsStore {
    #[cfg(windows)]
    key: std::sync::Mutex<winreg::RegKey>,
    #[cfg(not(windows))]
    fallback: std::sync::Mutex<std::collections::BTreeMap<String, String>>,
}

impl PrefsSettingsStore {
    /// 打开（必要时创建）设置节点。失败直接透传，不静默回退到空设置。
    pub fn open() -> Result<Self, String> {
        #[cfg(windows)]
        {
            use winreg::enums::{HKEY_CURRENT_USER, KEY_READ, KEY_WRITE};
            let hkcu = winreg::RegKey::predef(HKEY_CURRENT_USER);
            let (key, _disposition) = hkcu
                .create_subkey_with_flags(PREFS_PATH, KEY_READ | KEY_WRITE)
                .map_err(|error| format!("打开设置注册表失败：{error}"))?;
            Ok(Self {
                key: std::sync::Mutex::new(key),
            })
        }
        #[cfg(not(windows))]
        {
            Ok(Self {
                fallback: std::sync::Mutex::new(Default::default()),
            })
        }
    }

    /// 导出全部逻辑键值（已反解 Java Preferences 转义），用于一次性迁移到 SQLite。
    ///
    /// 只读不写；注册表里不是字符串的值跳过（当前设置均为 `REG_SZ`）。
    pub fn snapshot(&self) -> Vec<(String, String)> {
        #[cfg(windows)]
        {
            let guard = self.key.lock().unwrap_or_else(|error| error.into_inner());
            let mut out = Vec::new();
            for item in guard.enum_values().flatten() {
                let (encoded_name, _) = item;
                if let Ok(raw) = guard.get_value::<String, _>(&encoded_name) {
                    out.push((parse(&encoded_name), parse(&raw)));
                }
            }
            out.sort_by(|left, right| left.0.cmp(&right.0));
            out
        }
        #[cfg(not(windows))]
        {
            let guard = self.fallback.lock().unwrap_or_else(|error| error.into_inner());
            let mut out: Vec<(String, String)> = guard
                .iter()
                .map(|(key, value)| (key.clone(), value.clone()))
                .collect();
            out.sort_by(|left, right| left.0.cmp(&right.0));
            out
        }
    }
}

impl SettingsStore for PrefsSettingsStore {
    fn contains(&self, key: &str) -> bool {
        #[cfg(windows)]
        {
            let guard = self.key.lock().unwrap_or_else(|error| error.into_inner());
            guard.get_value::<String, _>(encode(key)).is_ok()
        }
        #[cfg(not(windows))]
        {
            let guard = self.fallback.lock().unwrap_or_else(|error| error.into_inner());
            guard.contains_key(key)
        }
    }

    fn get(&self, key: &str) -> String {
        #[cfg(windows)]
        {
            let guard = self.key.lock().unwrap_or_else(|error| error.into_inner());
            match guard.get_value::<String, _>(encode(key)) {
                Ok(raw) => parse(&raw),
                Err(_) => String::new(),
            }
        }
        #[cfg(not(windows))]
        {
            let guard = self.fallback.lock().unwrap_or_else(|error| error.into_inner());
            guard.get(key).cloned().unwrap_or_default()
        }
    }

    fn put(&self, key: &str, value: &str) {
        #[cfg(windows)]
        {
            let guard = self.key.lock().unwrap_or_else(|error| error.into_inner());
            let _ = guard.set_value(encode(key), &encode(value));
        }
        #[cfg(not(windows))]
        {
            let mut guard = self.fallback.lock().unwrap_or_else(|error| error.into_inner());
            guard.insert(key.to_string(), value.to_string());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 转义规则与注册表实测值一致() {
        // 取自真实注册表：STARRY_NIGHT 与一个已信任插件的内容哈希
        assert_eq!(encode("STARRY_NIGHT"), "/S/T/A/R/R/Y_/N/I/G/H/T");
        assert_eq!(
            encode("33753255075D7EFA89DF8CA79267EE6B0A5DDC716C5B3764B454B4F063C46D8B"),
            "33753255075/D7/E/F/A89/D/F8/C/A79267/E/E6/B0/A5/D/D/C716/C5/B3764/B454/B4/F063/C46/D8/B"
        );
    }

    #[test]
    fn 转义与反解可往返() {
        for raw in [
            "STARRY_NIGHT",
            "com.lifeboard.plugin.dsh|33753255075D7EFA89",
            "info,allData,plugin,actions",
            "path/with/slash",
            "中文与 ASCII 混排 ABC",
        ] {
            assert_eq!(parse(&encode(raw)), raw, "{raw} 往返失败");
        }
    }

    #[test]
    fn 反解真实注册表值() {
        let raw = "/D31/B76303/B2/B/D/F7/D6213/B634860/F32/D58/F5/C/B965/F/D2/E63/B/F55/F17/A7/A51385460";
        assert_eq!(
            parse(raw),
            "D31B76303B2BDF7D6213B634860F32D58F5CB965FD2E63BF55F17A7A51385460"
        );
    }
}
