//! 插件运行时（Phase 4）。
//!
//! ## 为什么复用 `js-engine` 的 C 桥，而不是在 Rust 里再编一份 QuickJS
//!
//! 仓库里已经有一份久经线上验证的 quickjs-ng 桥（`js-engine/src/main/cpp`）：
//! 内存上限、栈上限、模块加载、Promise/job 排空、中断处理都在 C 侧处理好了。
//! 再引入第二套 QuickJS 绑定（如 rquickjs）会带来两个引擎版本、两套边界行为，
//! 后续「Rust 宿主与 Kotlin 宿主产物一致」的验收会变成对两套引擎做差分。
//!
//! 因此 Rust 只做「加载同一份引擎 + 调用其 C ABI」：
//! - Windows：运行时加载 `lifeboard-js.dll`（与桌面 Kotlin 用的是同一构建产物）；
//! - Android/iOS：Phase 6 把同一份 C 桥按目标 ABI 编成 `.so` / `.a`，Rust 侧接同一套函数。
//!
//! ## 模块职责
//!
//! | 模块 | 职责 |
//! |---|---|
//! | [`engine`] | 引擎创建/执行/模块装载/宿主函数注册/Promise 落地 |
//! | [`ctx`] | `ctx.*` 函数清单与分发（同步本地实现 + 异步宿主接口） |
//! | [`metric`] | 指标时间桶聚合（与 Kotlin 同一口径） |
//! | [`lifecycle`] | 生命周期策略、常驻准入、租约与空闲回收 |
//! | [`package`] | `.jsplugin`/目录读取、manifest 校验、内容哈希 |
//! | [`runtime`] | 把上述能力装配成可调用的插件实例 |

pub mod capabilities;
pub mod ctx;
pub mod dataset;
pub mod dataset_store;
pub mod ech;
pub mod engine;
pub mod lifecycle;
pub mod metric;
pub mod package;
pub mod runtime;

#[cfg(test)]
mod dataset_bus_tests;
