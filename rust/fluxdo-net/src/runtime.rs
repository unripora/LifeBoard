//! 网络核心内部共享的 Tokio 运行时（宿主未提供运行时时兜底使用）。

use std::sync::OnceLock;
use tokio::runtime::Runtime;

static RUNTIME: OnceLock<Runtime> = OnceLock::new();

pub(crate) fn runtime() -> &'static Runtime {
    RUNTIME.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .thread_name("fluxdo-net")
            .build()
            .expect("Failed to create Tokio runtime")
    })
}
