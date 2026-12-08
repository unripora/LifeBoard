//! 插件包文件系统（对齐 Kotlin `DesktopPluginFileSystem`）。
//!
//! 根目录取用户主目录下的 `.lifeboard/js-plugins`，私��数据目录是
//! `.lifeboard/plugins/<pluginId>`。解包是攻击面：所有条目先校验路径安全，
//! 再按共享常量限制条目数与总解压体积，超过即拒绝。

use std::collections::BTreeMap;
use std::io::Read;
use std::path::{Path, PathBuf};

/// 插件包后缀，与 Kotlin `PluginFileSystem.JS_SUFFIX` 一致。
pub const JS_SUFFIX: &str = ".jsplugin";
/// 单个包解压后的总字节上限（16 MiB），防 zip bomb。
pub const MAX_UNCOMPRESSED_BYTES: u64 = 16 * 1024 * 1024;
/// 包内条目数上限。
pub const MAX_ENTRIES: usize = 512;

/// `~/.lifeboard`。
pub fn lifeboard_dir() -> PathBuf {
    std::env::var_os("USERPROFILE")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(PathBuf::from))
        .unwrap_or_else(|| PathBuf::from("."))
        .join(".lifeboard")
}

/// 插件包根目录，确保已创建。
pub fn plugins_root() -> PathBuf {
    let root = lifeboard_dir().join("js-plugins");
    let _ = std::fs::create_dir_all(&root);
    root
}

/// 插件私有数据目录，确保已创建。
pub fn plugin_data_dir(plugin_id: &str) -> Result<PathBuf, String> {
    if !is_safe_plugin_id(plugin_id) {
        return Err(format!("非法 pluginId：{plugin_id}"));
    }
    let dir = lifeboard_dir().join("plugins").join(plugin_id);
    std::fs::create_dir_all(&dir).map_err(|error| format!("创建插件数据目录失败：{error}"))?;
    Ok(dir)
}

/// 插件某个账号实例的私有数据目录，确保已创建。
///
/// 默认实例沿用旧目录 `plugins/<pluginId>`，升级后老数据原地可读；
/// 其它实例落在 `plugins/<pluginId>/instances/<instanceId>`。
pub fn plugin_instance_dir(plugin_id: &str, instance_id: &str) -> Result<PathBuf, String> {
    let base = plugin_data_dir(plugin_id)?;
    if instance_id.trim().is_empty() {
        return Ok(base);
    }
    if instance_id.contains(['/', '\\', ':']) || instance_id.contains("..") {
        return Err(format!("非法 instanceId：{instance_id}"));
    }
    let dir = base.join("instances").join(instance_id);
    std::fs::create_dir_all(&dir).map_err(|error| format!("创建插件实例目录失败：{error}"))?;
    Ok(dir)
}

/// pluginId 会拼进路径，必须先拦住空串、`..`、路径分隔符与冒号。
pub fn is_safe_plugin_id(plugin_id: &str) -> bool {
    !plugin_id.trim().is_empty()
        && !plugin_id.ends_with(['.', ' '])
        && !plugin_id.contains('/')
        && !plugin_id.contains('\\')
        && !plugin_id.contains(':')
        && !plugin_id.contains('\0')
}

/// 列出根目录下指定后缀的包文件名（已排序）。
pub fn list_archives(suffix: &str) -> Vec<String> {
    let mut names = Vec::new();
    if let Ok(entries) = std::fs::read_dir(plugins_root()) {
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            if let Some(name) = path.file_name().and_then(|value| value.to_str()) {
                if name.ends_with(suffix) {
                    names.push(name.to_string());
                }
            }
        }
    }
    names.sort();
    names
}

/// 包文件名是否安全：必须是纯文件名（无分隔符、无 `..`、无盘符/冒号、无 NUL）。
///
/// 包文件名会拼进 `plugins_root()`，且其去掉后缀的部分会被 `remove_dir_all`，
/// 不校验就能用 `..\..\Documents.x` 删到用户目录。
pub fn is_safe_archive_name(archive_name: &str) -> bool {
    !archive_name.trim().is_empty()
        && !archive_name.ends_with(['.', ' '])
        && !archive_name.contains("..")
        && !archive_name.contains('/')
        && !archive_name.contains('\\')
        && !archive_name.contains(':')
        && !archive_name.contains('\0')
}

/// 包文件的完整路径；文件名不安全时拒绝（不拼路径）。
pub fn archive_path(archive_name: &str) -> Result<PathBuf, String> {
    if !is_safe_archive_name(archive_name) {
        return Err(format!("非法插件包文件名：{archive_name}"));
    }
    Ok(plugins_root().join(archive_name))
}

/// 包对应的解压目录（`plugins_root()/{去掉后缀的包名}`）；文件名不安全时拒绝。
pub fn archive_dir(archive_name: &str) -> Result<PathBuf, String> {
    archive_path(archive_name)?;
    let stem = archive_name
        .rsplit_once('.')
        .map(|(name, _)| name)
        .unwrap_or(archive_name);
    // Windows 会折叠路径末尾的空格和点，空白 stem 可能落回插件根目录。
    if !is_safe_plugin_id(stem) {
        return Err(format!("非法插件包文件名：{archive_name}"));
    }
    Ok(plugins_root().join(stem))
}

/// 删除包文件；不存在或文件名非法返回 `false`。只读属性会先清掉（安装时冻结过）。
pub fn delete_archive(archive_name: &str) -> bool {
    let Ok(path) = archive_path(archive_name) else {
        return false;
    };
    if !path.is_file() {
        return false;
    }
    clear_readonly(&path);
    std::fs::remove_file(path).is_ok()
}

/// Windows 上删除/覆盖只读文件会失败，先清掉只读位。
pub fn clear_readonly(path: &Path) {
    if let Ok(metadata) = std::fs::metadata(path) {
        let mut permissions = metadata.permissions();
        if permissions.readonly() {
            permissions.set_readonly(false);
            let _ = std::fs::set_permissions(path, permissions);
        }
    }
}

/// 条目路径是否安全（拒绝绝对路径、`..` 与冒号）。
pub fn is_safe_entry_name(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with('/')
        && !name.starts_with('\\')
        && !name.contains("..")
        && !name.contains(':')
}

/// 是否属于随包保留的条目：manifest、包根脚本、`web/**` 静态资源与 `surface/**` 皮肤。
pub fn is_packaged_entry(name: &str) -> bool {
    if name == "manifest.json" {
        return true;
    }
    if name.ends_with(".js") && !name.starts_with("web/") && !name.starts_with("surface/") {
        return true;
    }
    if name.starts_with("surface/") {
        // 皮肤只保留脚本与样式：浏览器资源，不进 QuickJS 模块图
        let extension = name.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
        return matches!(extension.as_str(), "js" | "css");
    }
    is_web_asset(name)
}

fn is_web_asset(name: &str) -> bool {
    if !name.starts_with("web/") {
        return false;
    }
    let extension = name.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    matches!(
        extension.as_str(),
        "html"
            | "htm"
            | "css"
            | "js"
            | "mjs"
            | "svg"
            | "png"
            | "jpg"
            | "jpeg"
            | "gif"
            | "webp"
            | "avif"
            | "ico"
            | "woff"
            | "woff2"
            // 前端构建产物常见：部分库只出 ttf/otf，wasm 用于解码与压缩库
            | "ttf"
            | "otf"
            | "wasm"
            | "map"
            | "json"
            | "txt"
            // 网页自带音视频（与 P2 的后台播放是两条路：这里是页面内的素材，
            // 播放仍应交给宿主，否则折叠即断）
            | "mp3"
            | "wav"
            | "ogg"
            | "oga"
            | "m4a"
            | "webm"
            | "mp4"
    )
}

/// 读取包内容（只保留安全且需要打包的条目），带条目数与体积上限。
pub fn read_archive(archive_name: &str) -> Result<BTreeMap<String, Vec<u8>>, String> {
    let path = archive_path(archive_name)?;
    if !path.is_file() {
        return Err(format!("插件包不存在：{archive_name}"));
    }
    let file = std::fs::File::open(&path).map_err(|error| format!("打开插件包失败：{error}"))?;
    let mut archive =
        zip::ZipArchive::new(file).map_err(|error| format!("解析 ZIP 失败：{error}"))?;

    let mut files = BTreeMap::new();
    let mut total: u64 = 0;
    let mut count = 0usize;
    for index in 0..archive.len() {
        let mut entry = archive
            .by_index(index)
            .map_err(|error| format!("读取 ZIP 条目失败：{error}"))?;
        if entry.is_dir() {
            continue;
        }
        let name = entry.name().to_string();
        count += 1;
        if count > MAX_ENTRIES {
            return Err(format!("插件包条目数超过上限 {MAX_ENTRIES}"));
        }
        if !is_safe_entry_name(&name) || !is_packaged_entry(&name) {
            continue;
        }
        let mut bytes = Vec::new();
        entry
            .read_to_end(&mut bytes)
            .map_err(|error| format!("读取 ZIP 条目 {name} 失败：{error}"))?;
        total += bytes.len() as u64;
        if total > MAX_UNCOMPRESSED_BYTES {
            return Err(format!(
                "插件包解压后超过 {MAX_UNCOMPRESSED_BYTES} 字节上限"
            ));
        }
        files.insert(name, bytes);
    }
    Ok(files)
}

/// 把包解压到 `plugins_root()/{去掉后缀的包名}/`，返回目标目录。
#[allow(dead_code)] // 保留给「解包后调试/网页资源落盘」等后续调用点
pub fn extract_archive(archive_name: &str) -> Result<PathBuf, String> {
    let target = archive_dir(archive_name)?;
    let _ = std::fs::remove_dir_all(&target);
    std::fs::create_dir_all(&target)
        .map_err(|error| format!("无法创建解压目录 {}：{error}", target.display()))?;

    for (name, bytes) in read_archive(archive_name)? {
        let out = target.join(&name);
        if let Some(parent) = out.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|error| format!("创建目录失败（{}）：{error}", parent.display()))?;
        }
        std::fs::write(&out, &bytes)
            .map_err(|error| format!("写入 {} 失败：{error}", out.display()))?;
    }
    Ok(target)
}

/// 递归删除目录；失败静默（调用方只关心结果状态）。
pub fn delete_dir(path: &Path) {
    let _ = std::fs::remove_dir_all(path);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 非法插件id被拒绝() {
        assert!(is_safe_plugin_id("dsh"));
        assert!(is_safe_plugin_id("mihealth"));
        for bad in ["", " ", ".", "..", ".. ", "evil.", "evil ", "../evil", "a/b", "a\\b", "C:evil", "a\0b"] {
            assert!(!is_safe_plugin_id(bad), "{bad:?} 不应通过");
        }
    }

    #[test]
    fn 包文件名拒绝路径穿越() {
        assert!(is_safe_archive_name("dsh.jsplugin"));
        assert!(is_safe_archive_name("com.lifeboard.plugin.dsh.jsplugin"));
        for bad in [
            "",
            "..\\..\\Documents.x",
            "../../Documents.x",
            "a/b.jsplugin",
            "a\\b.jsplugin",
            "C:evil.jsplugin",
            "C:\\Users\\x.jsplugin",
            "..",
            "a\0b",
        ] {
            assert!(!is_safe_archive_name(bad), "{bad:?} 不应通过");
            assert!(archive_path(bad).is_err(), "{bad:?} 不应拼出路径");
            assert!(archive_dir(bad).is_err(), "{bad:?} 不应拼出目录");
            assert!(!delete_archive(bad), "{bad:?} 不应被删除");
        }
    }

    #[test]
    fn 解压目录拒绝会被Windows折叠的包名() {
        for bad in [".jsplugin", " .jsplugin", "   .jsplugin", "evil .jsplugin", "evil.jsplugin "] {
            assert!(archive_dir(bad).is_err(), "{bad:?} 不应拼出目录");
        }
    }

    #[test]
    fn 解包条目拒绝路径穿越() {
        assert!(is_safe_entry_name("manifest.json"));
        assert!(is_safe_entry_name("web/index.html"));
        for bad in ["../evil.js", "/etc/passwd", "C:evil.js", "web/../../x"] {
            assert!(!is_safe_entry_name(bad), "{bad:?} 不应通过");
        }
    }

    #[test]
    fn 只打包清单入口脚本与网页资源() {
        assert!(is_packaged_entry("manifest.json"));
        assert!(is_packaged_entry("main.js"));
        assert!(is_packaged_entry("web/index.html"));
        assert!(!is_packaged_entry("secret.txt"));
        assert!(!is_packaged_entry("web/index.exe"));
    }
}
