//! 桌面平台能力实现（Phase 8.6 阶段 B）。
//!
//! 核心只依赖 trait，这里提供 Windows 桌面侧的具体实现：
//! - [`secret`]：DPAPI 加解密（对齐 Kotlin `DpapiSecretCodec`）；
//! - [`files`]：插件包根目录、私有数据目录、解包上限与路径穿越防护；
//! - [`dialog`]：阻塞式文件选择（对齐 `AwtDesktopShell` 的对话框）。

pub mod dialog;
pub mod files;
pub mod migration;
pub mod plugin_store;
pub mod prefs;
pub mod storage_maintenance;
pub mod secret;
