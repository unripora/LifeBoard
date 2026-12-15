//! FluxDO net_core 移植版构建脚本。
//!
//! 与原版差异：
//! - 不再在编译期生成/嵌入共享 CA 证书；LifeBoard 使用运行时每设备 CA，由宿主下发；
//! - 不再向 FluxDO 的 assets/android 工程路径复制证书；
//! - 保留 Android 静态链接 C++ 运行库的补充链接项。

fn main() {
    // 安卓静态链接 C++ 运行库（见原仓库 core/.cargo/config.toml）：NDK 把它拆成
    // libc++_static.a 与 libc++abi.a，BoringSSL 只声明了前者，异常与类型信息符号在后者里，这里补上。
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("android") {
        println!("cargo:rustc-link-lib=c++abi");
    }
}
