//! 沉浸页 MITM 的每设备 CA。
//!
//! - 证书首次使用时由 `fluxdo_net::cert` 生成，私钥用 Windows DPAPI 加密后落在
//!   应用数据目录，不进仓库、不上传；
//! - 只有用户在设置页显式点击「安装」才会写入「当前用户 → 受信任的根证书颁发
//!   机构」，`certutil` 按 SHA-1 指纹精确增删，不影响设备上的其它 CA；
//! - 卸载同样由用户显式触发，避免留下浏览器永久信任的自签根。
//!
//! 非 Windows 平台没有用户根证书存储与 DPAPI，直接返回明确错误。

use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use base64::Engine as _;
use sha1::{Digest, Sha1};
use tauri::{AppHandle, Manager};

/// CA 证书（PEM，公开材料）。
const CERT_FILE: &str = "ca.crt";
/// CA 私钥（Windows 下为 DPAPI 密文）。
const KEY_FILE: &str = "ca.key";
/// `certutil` 写入根证书时 Windows 会弹出安全警告，等用户点「是」；
/// 这里留足操作时间，超时才中止（不会静默安装）。
const STORE_BUDGET: Duration = Duration::from_secs(180);
/// 生成与安装只允许一个线程进行，避免两个桥调用同时生成两份 CA。
static CA_LOCK: Mutex<()> = Mutex::new(());

#[derive(Clone, Debug)]
pub(crate) struct DeviceCa {
    pub(crate) cert_pem: String,
    pub(crate) key_pem: String,
    /// Windows 风格的 SHA-1 指纹（大写无分隔），用于精确增删根证书。
    pub(crate) thumbprint: String,
    pub(crate) cert_path: PathBuf,
}

/// 取（必要时生成）本机 CA。已存在但过期或损坏时重新生成。
pub(crate) fn ensure(app: &AppHandle) -> Result<DeviceCa, String> {
    let _guard = CA_LOCK.lock().unwrap_or_else(|error| error.into_inner());
    if let Some(ca) = load(app)? {
        return Ok(ca);
    }
    let (cert_pem, key_pem) = fluxdo_net::cert::generate_ca_pem()
        .map_err(|error| format!("生成本地 CA 失败：{}", error.diagnostic_message()))?;
    let dir = ca_dir(app)?;
    std::fs::create_dir_all(&dir).map_err(|error| format!("创建 CA 目录失败：{error}"))?;
    let cert_path = dir.join(CERT_FILE);
    // 旧证书（过期/损坏被替换时）若曾安装到根存储，先记下指纹，等新证书落盘后清掉，
    // 避免根证书在用户存储里越堆越多。
    let previous_thumbprint = std::fs::read_to_string(&cert_path)
        .ok()
        .and_then(|pem| thumbprint(&pem).ok());
    std::fs::write(&cert_path, cert_pem.as_bytes())
        .map_err(|error| format!("写入 CA 证书失败：{error}"))?;
    std::fs::write(dir.join(KEY_FILE), seal_key(key_pem.as_bytes())?)
        .map_err(|error| format!("写入 CA 私钥失败：{error}"))?;
    let current = thumbprint(&cert_pem)?;
    if let Some(old) = previous_thumbprint.filter(|old| *old != current) {
        if let Ok(result) = certutil(&["-user", "-delstore", "Root", &old]) {
            if result.success {
                crate::log_line(&format!("surface-ca: 已移除旧证书存储条目 {old}"));
            }
        }
    }
    crate::log_line("surface-ca: 已生成本机 CA");
    Ok(DeviceCa {
        thumbprint: current,
        cert_pem,
        key_pem,
        cert_path,
    })
}

/// CA 是否已安装到当前用户的根证书存储。
///
/// `-verifystore` 只校验存储且对不存在的指纹也返回成功，这里必须用 `-store`
/// 按指纹精确查询：命中返回 0，未命中返回 `NTE_NOT_FOUND`。
pub(crate) fn installed(ca: &DeviceCa) -> Result<bool, String> {
    let result = certutil(&["-user", "-store", "Root", &ca.thumbprint])?;
    Ok(result.success)
}

/// 桥方法 `surface.cert.*` 的状态快照。
pub(crate) fn status(app: &AppHandle) -> Result<serde_json::Value, String> {
    let Some(ca) = load(app)? else {
        return Ok(serde_json::json!({
            "supported": cfg!(windows),
            "generated": false,
            "installed": false,
        }));
    };
    Ok(serde_json::json!({
        "supported": cfg!(windows),
        "generated": true,
        "installed": installed(&ca)?,
        "thumbprint": ca.thumbprint,
    }))
}

/// 安装到「当前用户 → 受信任的根证书颁发机构」。
pub(crate) fn install(app: &AppHandle) -> Result<serde_json::Value, String> {
    #[cfg(not(windows))]
    {
        let _ = app;
        return Err("当前平台不支持安装本地 CA".into());
    }
    #[cfg(windows)]
    {
        let ca = ensure(app)?;
        if installed(&ca)? {
            return status(app);
        }
        let path = ca.cert_path.to_string_lossy().to_string();
        let result = certutil(&["-user", "-addstore", "-f", "Root", &path])?;
        if !result.success {
            return Err(format!("安装本地 CA 失败：{}", result.detail()));
        }
        crate::log_line("surface-ca: 已安装到当前用户根证书存储");
        status(app)
    }
}

/// 从当前用户的根证书存储移除本机 CA（按指纹，不影响其它证书）。
pub(crate) fn uninstall(app: &AppHandle) -> Result<serde_json::Value, String> {
    #[cfg(not(windows))]
    {
        let _ = app;
        return Err("当前平台不支持卸载本地 CA".into());
    }
    #[cfg(windows)]
    {
        let Some(ca) = load(app)? else {
            return status(app);
        };
        let result = certutil(&["-user", "-delstore", "Root", &ca.thumbprint])?;
        if !result.success {
            return Err(format!("卸载本地 CA 失败：{}", result.detail()));
        }
        crate::log_line("surface-ca: 已从当前用户根证书存储移除");
        status(app)
    }
}

fn ca_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let base = app
        .path()
        .app_local_data_dir()
        .map_err(|error| format!("无法定位应用数据目录：{error}"))?;
    Ok(base.join("surface-ca"))
}

/// 读取已持久化的 CA；缺失、解密失败或校验不通过都按「不存在」处理。
fn load(app: &AppHandle) -> Result<Option<DeviceCa>, String> {
    let dir = ca_dir(app)?;
    let cert_path = dir.join(CERT_FILE);
    let (Ok(cert_pem), Ok(sealed)) = (
        std::fs::read_to_string(&cert_path),
        std::fs::read(dir.join(KEY_FILE)),
    ) else {
        return Ok(None);
    };
    let Ok(key_pem) = open_key(&sealed) else {
        return Ok(None);
    };
    let Ok(key_pem) = String::from_utf8(key_pem) else {
        return Ok(None);
    };
    if fluxdo_net::cert::validate_ca_pem(&cert_pem, &key_pem).is_err() {
        return Ok(None);
    }
    Ok(Some(DeviceCa {
        thumbprint: thumbprint(&cert_pem)?,
        cert_pem,
        key_pem,
        cert_path,
    }))
}

/// 证书 PEM → DER 的 SHA-1 指纹（Windows 证书存储使用的形式）。
fn thumbprint(cert_pem: &str) -> Result<String, String> {
    let body: String = cert_pem
        .lines()
        .filter(|line| !line.trim_start().starts_with("-----"))
        .collect();
    let der = base64::engine::general_purpose::STANDARD
        .decode(body.trim())
        .map_err(|_| "CA 证书 PEM 解码失败".to_string())?;
    let mut hasher = Sha1::new();
    hasher.update(&der);
    Ok(hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02X}"))
        .collect())
}

#[cfg(windows)]
fn seal_key(plain: &[u8]) -> Result<Vec<u8>, String> {
    use lifeboard_core::platform::SecretCodec;
    crate::platform::secret::DpapiCodec.seal(plain)
}

#[cfg(not(windows))]
fn seal_key(plain: &[u8]) -> Result<Vec<u8>, String> {
    Ok(plain.to_vec())
}

#[cfg(windows)]
fn open_key(sealed: &[u8]) -> Result<Vec<u8>, String> {
    use lifeboard_core::platform::SecretCodec;
    crate::platform::secret::DpapiCodec.open(sealed)
}

#[cfg(not(windows))]
fn open_key(sealed: &[u8]) -> Result<Vec<u8>, String> {
    Ok(sealed.to_vec())
}

struct CertutilResult {
    success: bool,
    output: String,
}

impl CertutilResult {
    fn detail(&self) -> String {
        let text = self.output.trim();
        if text.is_empty() {
            return "certutil 未返回原因".into();
        }
        // 只保留最后几行，避免把整段证书列表塞进错误提示。
        let lines: Vec<&str> = text.lines().rev().take(3).collect();
        lines.into_iter().rev().collect::<Vec<_>>().join("；")
    }
}

/// 运行 `certutil` 并限制等待时间：安装根证书可能弹出系统安全警告，
/// 超时后杀掉进程并提示用户重新操作，避免桥调用永久挂起。
fn certutil(args: &[&str]) -> Result<CertutilResult, String> {
    #[cfg(not(windows))]
    {
        let _ = args;
        return Err("当前平台不支持证书存储操作".into());
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        use std::process::{Command, Stdio};
        /// CREATE_NO_WINDOW：GUI 发行版不应闪出控制台窗口。
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let mut child = Command::new("certutil")
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|error| format!("无法启动 certutil：{error}"))?;
        let deadline = Instant::now() + STORE_BUDGET;
        loop {
            match child.try_wait() {
                Ok(Some(_)) => break,
                Ok(None) if Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(200));
                }
                Ok(None) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(
                        "等待证书存储操作超时：请在系统「安全警告」弹窗点「是」后重试".into(),
                    );
                }
                Err(error) => return Err(format!("等待 certutil 失败：{error}")),
            }
        }
        let output = child
            .wait_with_output()
            .map_err(|error| format!("读取 certutil 结果失败：{error}"))?;
        let text = format!(
            "{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        Ok(CertutilResult {
            success: output.status.success(),
            output: text,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 指纹按_der_的_sha1_计算() {
        let (cert, _) = fluxdo_net::cert::generate_ca_pem().unwrap();
        let value = thumbprint(&cert).unwrap();
        assert_eq!(value.len(), 40);
        assert!(value.chars().all(|ch| ch.is_ascii_hexdigit() && !ch.is_ascii_lowercase()));
        assert!(thumbprint("not a pem").is_err());
    }

    #[test]
    fn 生成的_ca_通过核心校验且错误密钥被拒绝() {
        let (cert, key) = fluxdo_net::cert::generate_ca_pem().unwrap();
        assert!(fluxdo_net::cert::validate_ca_pem(&cert, &key).is_ok());
        let (_, other) = fluxdo_net::cert::generate_ca_pem().unwrap();
        assert!(fluxdo_net::cert::validate_ca_pem(&cert, &other).is_err());
    }

    /// 真实证书存储的安装/检测/卸载。会改动当前用户的根证书，且 Windows 会弹出
    /// 「安全警告」，必须人工点「是」才能完成，默认不跑：
    /// `cargo test --bin lifeboard-shell surface_ca -- --ignored`
    #[cfg(windows)]
    #[test]
    #[ignore = "会写入当前用户根证书存储，且需要人工在系统弹窗点「是」"]
    fn 安装与卸载走真实证书存储() {
        let (cert_pem, key_pem) = fluxdo_net::cert::generate_ca_pem().unwrap();
        let dir = std::env::temp_dir().join(format!("lifeboard-ca-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let cert_path = dir.join(CERT_FILE);
        std::fs::write(&cert_path, cert_pem.as_bytes()).unwrap();
        let ca = DeviceCa {
            thumbprint: thumbprint(&cert_pem).unwrap(),
            cert_pem,
            key_pem,
            cert_path: cert_path.clone(),
        };
        if installed(&ca).unwrap() {
            // 上一次异常退出可能留下测试证书，先清掉。
            let _ = certutil(&["-user", "-delstore", "Root", &ca.thumbprint]);
        }
        assert!(!installed(&ca).unwrap());
        let path = cert_path.to_string_lossy().to_string();
        let added = certutil(&["-user", "-addstore", "-f", "Root", &path]).unwrap();
        assert!(added.success, "{}", added.detail());
        assert!(installed(&ca).unwrap());
        let deleted = certutil(&["-user", "-delstore", "Root", &ca.thumbprint]).unwrap();
        assert!(deleted.success, "{}", deleted.detail());
        assert!(!installed(&ca).unwrap());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
