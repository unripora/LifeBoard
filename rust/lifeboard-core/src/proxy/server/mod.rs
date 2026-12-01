//! 代理端口实现：生命周期与状态在 `service`，HTTP 处理在 `http`，测试单独放 `tests`。

mod http;
mod service;
#[cfg(test)]
mod tests;

pub use service::{AllowlistInfo, ProxyService};
