//! 绑定生成器入口：`cargo run --bin uniffi-bindgen -- generate ...`
//!
//! 产物写到 `build/`（不入库）；Kotlin 绑定给 Android，Swift 绑定给后置的 iOS。

fn main() {
    uniffi::uniffi_bindgen_main();
}
