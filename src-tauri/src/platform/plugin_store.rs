//! 内容寻址插件包存储（schema v26 配套路径）。
//!
//! 目录与既有插件私有数据目录 `~/.lifeboard/plugins/<pluginId>` 分开，避免
//! `packages/` 等子目录与某个插件 id 冲突：
//!   `~/.lifeboard/plugin-store/packages/<blob_hash>.jsplugin`
//!   `~/.lifeboard/plugin-store/staging/`
//!   `~/.lifeboard/plugin-store/extracted/`
//!
//! 旧 `~/.lifeboard/js-plugins/<pluginId>.jsplugin` 在 Phase 1 保持只读可用，
//! Phase 2 切换后再停止写入。

use crate::platform::files;
use sha2::{Digest, Sha256};
use std::io::Write;
use std::path::{Path, PathBuf};

pub const STORE_DIR_NAME: &str = "plugin-store";
pub const PACKAGES_DIR_NAME: &str = "packages";
pub const STAGING_DIR_NAME: &str = "staging";
pub const EXTRACTED_DIR_NAME: &str = "extracted";

pub fn store_root() -> PathBuf {
    files::lifeboard_dir().join(STORE_DIR_NAME)
}

pub fn packages_dir() -> PathBuf {
    let dir = store_root().join(PACKAGES_DIR_NAME);
    let _ = std::fs::create_dir_all(&dir);
    dir
}

pub fn staging_dir() -> PathBuf {
    let dir = store_root().join(STAGING_DIR_NAME);
    let _ = std::fs::create_dir_all(&dir);
    dir
}

pub fn extracted_dir() -> PathBuf {
    let dir = store_root().join(EXTRACTED_DIR_NAME);
    let _ = std::fs::create_dir_all(&dir);
    dir
}

/// blob 哈希只接受 64 位小写十六进制，避免路径穿越。
pub fn is_valid_blob_hash(hash: &str) -> bool {
    hash.len() == 64 && hash.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

pub fn package_path(blob_hash: &str) -> Result<PathBuf, String> {
    if !is_valid_blob_hash(blob_hash) {
        return Err(format!("非法 blob 哈希：{blob_hash}"));
    }
    Ok(packages_dir().join(format!("{blob_hash}.jsplugin")))
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(out, "{byte:02x}");
    }
    out
}

/// 把字节原子写入内容寻址目录；已存在且大小相同则直接复用。
pub fn store_blob_bytes(blob_hash: &str, bytes: &[u8]) -> Result<PathBuf, String> {
    let target = package_path(blob_hash)?;
    if let Ok(meta) = std::fs::metadata(&target) {
        if meta.is_file() && meta.len() == bytes.len() as u64 {
            return Ok(target);
        }
    }
    let temp = staging_dir().join(format!("{blob_hash}.jsplugin.part"));
    write_file_sync(&temp, bytes)?;
    if target.exists() {
        files::clear_readonly(&target);
        let _ = std::fs::remove_file(&target);
    }
    std::fs::rename(&temp, &target)
        .map_err(|error| format!("落盘插件包失败（{}）：{error}", target.display()))?;
    Ok(target)
}

/// 从旧包文件复制到内容寻址目录；返回 (blob_hash, 目标路径)。
pub fn store_blob_from_file(source: &Path) -> Result<(String, PathBuf), String> {
    let bytes = std::fs::read(source)
        .map_err(|error| format!("读取旧插件包失败（{}）：{error}", source.display()))?;
    if bytes.is_empty() {
        return Err(format!("插件包为空：{}", source.display()));
    }
    let blob_hash = sha256_hex(&bytes);
    let path = store_blob_bytes(&blob_hash, &bytes)?;
    Ok((blob_hash, path))
}

/// 清理中断遗留的 `.part`（只清 staging，不动正式包）。
pub fn cleanup_staging_parts() {
    if let Ok(entries) = std::fs::read_dir(staging_dir()) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_file() && path.extension().and_then(|value| value.to_str()) == Some("part") {
                let _ = std::fs::remove_file(path);
            }
        }
    }
}

fn write_file_sync(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|error| format!("创建目录失败（{}）：{error}", parent.display()))?;
    }
    let mut file = std::fs::File::create(path)
        .map_err(|error| format!("创建临时文件失败（{}）：{error}", path.display()))?;
    file.write_all(bytes)
        .map_err(|error| format!("写入临时文件失败（{}）：{error}", path.display()))?;
    file.sync_all()
        .map_err(|error| format!("同步临时文件失败（{}）：{error}", path.display()))?;
    Ok(())
}
