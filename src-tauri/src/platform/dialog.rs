//! 阻塞式文件选择（对齐 `AwtDesktopShell` 的插件包选择框）。
//!
//! 核心的 [`FilePicker`] 是同步接口；`rfd` 的对话框在当前线程阻塞即可，
//! 调用方（`plugin.install` 的桥处理器）本身就跑在阻塞任务里。

use lifeboard_core::platform::plugin::FilePicker;
use crate::platform::files::JS_SUFFIX;

/// 选择 `.jsplugin` 插件包。
pub struct BlockingFilePicker;

impl FilePicker for BlockingFilePicker {
    fn pick_file(&self) -> Option<String> {
        let extension = JS_SUFFIX.trim_start_matches('.');
        rfd::FileDialog::new()
            .add_filter("LifeBoard 插件", &[extension])
            .set_title("选择插件包")
            .pick_file()
            .map(|path| path.to_string_lossy().into_owned())
    }
}
