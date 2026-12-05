//! 传输抽象：core 只定义「怎么搬字节」，不关心 WebDAV 还是对象存储。
//!
//! 桌面用 `reqwest` 实现，Android 用 OkHttp 实现，两端共用同一套
//! 导出、合并、落地逻辑（见 [`super::runner`]）。

/// 远端对象。
#[derive(Debug, Clone)]
pub struct RemoteObject {
    pub bytes: Vec<u8>,
    /// 服务端返回的 ETag；不支持时为空。只用于设备列表的条件写。
    pub etag: Option<String>,
}

/// 传输层错误，保留语义供上层区分「没网」「没权限」「被别人先写了」。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TransportError {
    /// 目标不存在（首次同步时是正常情况）。
    NotFound,
    /// 条件写失败：远端已被其他设备修改。
    PreconditionFailed,
    /// 账号密码错误或权限不足。
    Unauthorized,
    /// 网络错误。
    Network(String),
    /// 服务端返回了非预期状态。
    Protocol(String),
}

impl std::fmt::Display for TransportError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NotFound => write!(f, "远端对象不存在"),
            Self::PreconditionFailed => write!(f, "远端已被其他设备修改"),
            Self::Unauthorized => write!(f, "认证失败，请检查账号或密码"),
            Self::Network(message) => write!(f, "网络错误：{message}"),
            Self::Protocol(message) => write!(f, "服务端响应异常：{message}"),
        }
    }
}

/// 条件写传这个值时使用 `If-None-Match: *`，仅在对象尚不存在时创建。
/// 实际 HTTP 实体标签含引号，和这个标记不同。
pub const CREATE_ONLY: &str = "*";

/// 同步通道。所有 URL 都是完整地址，由调用方拼接。
pub trait SyncTransport: Send + Sync {
    /// 确保目录存在。对象存储实现可以什么都不做。
    fn ensure_dir(&self, url: &str) -> Result<(), TransportError>;

    /// 读取；不存在返回 `Ok(None)`。
    fn get(&self, url: &str) -> Result<Option<RemoteObject>, TransportError>;

    /// 写入；`if_match` 有值时要求服务端做条件写。返回新的 ETag（若有）。
    fn put(
        &self,
        url: &str,
        body: &[u8],
        if_match: Option<&str>,
    ) -> Result<Option<String>, TransportError>;
}

/// 拼接远端路径，避免调用方各自处理多余的斜杠。
pub fn join_url(root: &str, path: &str) -> String {
    format!(
        "{}/{}",
        root.trim_end_matches('/'),
        path.trim_start_matches('/')
    )
}
