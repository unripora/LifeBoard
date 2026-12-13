//! 宿主能力协商（`manifest.requires`）。
//!
//! ## 为什么放在 core
//!
//! 「插件需要宿主具备哪些能力」这套名字与判定规则此前只在 Kotlin
//! `HostCapabilities` 里有一份，桌面 Rust 加载器完全没有校验——插件声明了
//! 本机没有的能力，桌面照样加载，然后在运行期以 `undefined is not a function`
//! 之类的方式失败。两边名单还各自增删，长期必然漂移。
//!
//! 于是把**能力名常量 + 判定逻辑**收敛到这里作为唯一真源：
//! - 桌面加载器直接用 [`unmet`] 拒载；
//! - Kotlin `HostCapabilities` 与 [`ALL_CAPABILITY_NAMES`] 逐项对齐，
//!   由 `plugin_capabilities_match_kotlin` 交叉测试锁死；
//! - 具体实现的注册代码仍各写一份（两端桥接本来就不同），
//!   单一源约束的是「名单」，不是「实现」。
//!
//! ## 维护规则
//!
//! 一项能力必须在**代码确实可用并通过测试**后才能列入对应平台的能力集；
//! 规划中、尚未实现的能力不得提前写入，否则插件会以为自己能用而被放行。
//! 删除或改语义必须换新名称，禁止同名复用（旧宿主不会识别新语义）。

/// 结构化错误码与错误信封
pub const CONTRACT_ERROR_CODE: &str = "contract.errorCode";

/// 登录意图（open/submit/restart/abandon）
pub const CONTRACT_LOGIN_INTENT: &str = "contract.loginIntent";

/// 页面查询区分 view/surface，并允许插件运行时 `webPage({budgetMs})`
pub const CONTRACT_SURFACE_PAGE_V1: &str = "contract.surfacePage.v1";

/// 文件读写（用于状态保存与缓存）
pub const CTX_FILES_WRITE: &str = "ctx.files.write";

/// 凭据读写
pub const CTX_CREDENTIALS: &str = "ctx.credentials";

/// 插件主动发本地通知
pub const CTX_NOTIFY: &str = "ctx.notify";

/// 宿主托管的实时订阅
pub const CTX_LIVE: &str = "ctx.live";

/// 历史指标时间桶聚合查询
pub const CTX_METRIC_SERIES: &str = "ctx.metricSeries";

/// 插件数据集总线
pub const CTX_DATASET: &str = "ctx.dataset";

/// 声明式页面读取（依赖沉浸容器注入读取通道）
pub const CTX_SURFACE_READ: &str = "ctx.surface.read";

/// 把沉浸页登录态同步到插件 HTTP 会话
pub const CTX_AUTH_ENSURE_SESSION: &str = "ctx.auth.ensureSession";

/// 在沉浸页里发起同源 GET 并取回 JSON
pub const CTX_SURFACE_JSON: &str = "ctx.surface.json";

/// 宿主驱动的后台任务（`ctx.task.run` + 插件导出 `taskStep`）
pub const CTX_TASK: &str = "ctx.task";

/// 沉浸页皮肤（`surface/skin.js` + `surface/skin.css`，document-start 注入）
pub const CONTRACT_SURFACE_SKIN: &str = "contract.surfaceSkin.v1";

/// 能力名全集。Kotlin `HostCapabilities` 的常量必须与此逐项一致。
pub const ALL_CAPABILITY_NAMES: [&str; 14] = [
    CONTRACT_ERROR_CODE,
    CONTRACT_LOGIN_INTENT,
    CONTRACT_SURFACE_PAGE_V1,
    CONTRACT_SURFACE_SKIN,
    CTX_FILES_WRITE,
    CTX_CREDENTIALS,
    CTX_NOTIFY,
    CTX_LIVE,
    CTX_METRIC_SERIES,
    CTX_DATASET,
    CTX_SURFACE_READ,
    CTX_AUTH_ENSURE_SESSION,
    CTX_SURFACE_JSON,
    CTX_TASK,
];

/// 桌面端（`src-tauri`）当前真正可用的能力。
///
/// 与 Android 的差异只有 [CTX_SURFACE_READ]：桌面容器尚未接入沉浸页
/// 读取通道，调用会如实报错，因此不能对插件放行。
/// [CTX_TASK] 未列入——真机取消/进度验收完成前不作为可依赖能力。
pub const DESKTOP_SUPPORTED: [&str; 12] = [
    CONTRACT_ERROR_CODE,
    CONTRACT_LOGIN_INTENT,
    CONTRACT_SURFACE_PAGE_V1,
    CONTRACT_SURFACE_SKIN,
    CTX_FILES_WRITE,
    CTX_CREDENTIALS,
    CTX_NOTIFY,
    CTX_LIVE,
    CTX_METRIC_SERIES,
    CTX_DATASET,
    CTX_AUTH_ENSURE_SESSION,
    CTX_SURFACE_JSON,
];

/// 校验插件声明的能力是否都被 `supported` 满足。
///
/// 返回未满足项（保持声明顺序、去重）；空表示通过。
pub fn unmet(requires: &[String], supported: &[&str]) -> Vec<String> {
    let mut result: Vec<String> = Vec::new();
    for name in requires {
        if !supported.iter().any(|item| item == name) && !result.contains(name) {
            result.push(name.clone());
        }
    }
    result
}

/// 生成可直接展示给用户的拒载原因，与 Kotlin 文案保持一致。
pub fn reject_reason(requires: &[String], unmet: &[String]) -> String {
    format!(
        "插件需要宿主能力 {}，本机 LifeBoard 未提供；请升级宿主或安装兼容版本（声明：{}）",
        unmet.join("、"),
        requires.join("、")
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 桌面能力集必须是全集的子集，且差集恰好是两条**未接入/未验收**的能力。
    #[test]
    fn desktop_subset_differs_only_by_unverified() {
        for name in DESKTOP_SUPPORTED {
            assert!(ALL_CAPABILITY_NAMES.contains(&name), "桌面能力 {name} 不在全集");
        }
        let diff: Vec<&str> = ALL_CAPABILITY_NAMES
            .iter()
            .copied()
            .filter(|name| !DESKTOP_SUPPORTED.contains(name))
            .collect();
        assert_eq!(
            diff,
            vec![CTX_SURFACE_READ, CTX_TASK],
            "桌面与全集的差异应只有 surface.read（未接入）与 task（未验收）"
        );    }

    #[test]
    fn unmet_keeps_order_and_dedups() {
        let requires = vec![
            "ctx.notify".to_string(),
            "ctx.surface.read".to_string(),
            "ctx.notify".to_string(),
            "nope.v9".to_string(),
        ];
        let unmet = unmet(&requires, &DESKTOP_SUPPORTED);
        assert_eq!(unmet, vec!["ctx.surface.read".to_string(), "nope.v9".to_string()]);
    }

    #[test]
    fn satisfied_requires_pass() {
        let requires = vec![CTX_NOTIFY.to_string(), CTX_DATASET.to_string()];
        assert!(unmet(&requires, &DESKTOP_SUPPORTED).is_empty());
    }

    #[test]
    fn reject_reason_mentions_unmet_and_declared() {
        let requires = vec![CTX_SURFACE_READ.to_string()];
        let text = reject_reason(&requires, &unmet(&requires, &DESKTOP_SUPPORTED));
        assert!(text.contains(CTX_SURFACE_READ));
    }

    /// 两端名单漂移防护：Kotlin `HostCapabilities` 的常量与 `ALL` 集合
    /// 必须与这里的清单一致。core 是唯一真源，Kotlin 只允许跟随。
    ///
    /// 直接读源码而不是读产物：这条测试要在「改完一边、还没构建另一边」时
    /// 就红，才能起到拦截作用。
    #[test]
    fn kotlin_host_capabilities_match_core() {
        const SOURCE: &str =
            include_str!("../../../../shared/src/jvmMain/kotlin/com/lifeboard/shared/plugin/js/HostCapabilities.kt");

        // const val NAME = "value"
        let mut constants: Vec<(String, String)> = Vec::new();
        for line in SOURCE.lines() {
            let trimmed = line.trim();
            let Some(rest) = trimmed.strip_prefix("const val ") else {
                continue;
            };
            let Some((name, value)) = rest.split_once('=') else {
                continue;
            };
            let value = value.trim();
            if let Some(inner) = value.strip_prefix('"').and_then(|v| v.strip_suffix('"')) {
                constants.push((name.trim().to_string(), inner.to_string()));
            }
        }
        assert!(!constants.is_empty(), "没能从 Kotlin 源码解析出能力常量");

        // ALL 集合里引用的常量名（先去掉 `//` 注释，再按逗号切）
        let all_start = SOURCE.find("val ALL: Set<String> = setOf(").expect("找不到 ALL 集合");
        let after = &SOURCE[all_start..];
        let body = &after[after.find('(').unwrap() + 1..];
        let body = &body[..body.find(')').expect("ALL 集合未闭合")];
        let code_only: String = body
            .lines()
            .map(|line| line.split("//").next().unwrap_or(""))
            .collect::<Vec<_>>()
            .join(" ");
        let all_names: Vec<&str> = code_only
            .split(',')
            .map(|item| item.trim())
            .filter(|item| !item.is_empty())
            .collect();

        // 每个 core 能力名都必须在 Kotlin 有对应常量
        for name in ALL_CAPABILITY_NAMES {
            assert!(
                constants.iter().any(|(_, value)| value == name),
                "core 能力 {name} 在 Kotlin HostCapabilities 中缺失"
            );
        }

        // Kotlin ALL 放行的每一项都必须是 core 认识的能力
        for symbol in &all_names {
            let value = constants
                .iter()
                .find(|(name, _)| name == symbol)
                .map(|(_, value)| value.clone())
                .unwrap_or_else(|| panic!("ALL 引用了未定义的常量 {symbol}"));
            assert!(
                ALL_CAPABILITY_NAMES.contains(&value.as_str()),
                "Kotlin ALL 放行了 core 不认识的能力 {value}"
            );
        }

        // `ctx.task` 已定义但两端都还没放行（真机验收前），避免误放
        assert!(
            !all_names.contains(&"CTX_TASK"),
            "ctx.task 未通过验收，不应出现在 Kotlin ALL 中"
        );
    }
}
