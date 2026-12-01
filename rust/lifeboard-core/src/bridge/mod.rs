//! 桥路由与统一信封（Phase 3.6 的最小闭环）。
//!
//! 与 Kotlin `BridgeDispatcher` 语义一致：方法名 → 处理器，成功
//! `{ok:true,result}`，失败 `{ok:false,error:{code,message}}`。外壳（Tauri IPC、
//! UniFFI）只负责把字符串/结构体转进转出，不重复实现业务判断。

use serde_json::{json, Value};
use std::collections::HashMap;

pub mod methods;
pub mod params;

use crate::db::SCHEMA_VERSION;
use crate::CORE_VERSION;

/// 业务失败：带稳定错误码，前端按码分支、按文案展示。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BridgeError {
    pub code: String,
    pub message: String,
}

impl BridgeError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self { code: code.into(), message: message.into() }
    }

    pub fn method_not_found(method: &str) -> Self {
        Self::new("METHOD_NOT_FOUND", format!("未知桥方法：{method}"))
    }
}

type Handler = Box<dyn Fn(Option<&Value>) -> Result<Value, BridgeError> + Send + Sync>;

/// 方法注册表。
#[derive(Default)]
pub struct Dispatcher {
    handlers: HashMap<String, Handler>,
}

impl Dispatcher {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn register(
        &mut self,
        method: &str,
        handler: impl Fn(Option<&Value>) -> Result<Value, BridgeError> + Send + Sync + 'static,
    ) {
        self.handlers.insert(method.to_string(), Box::new(handler));
    }

    /// 派发一次调用，永远返回完整信封（错误也是正常回包，不抛到外壳层）。
    pub fn dispatch(&self, method: &str, params: Option<&Value>) -> Value {
        match self.handlers.get(method) {
            Some(handler) => match handler(params) {
                Ok(result) => envelope_ok(result),
                Err(error) => envelope_err(&error),
            },
            None => envelope_err(&BridgeError::method_not_found(method)),
        }
    }

    /// 已注册方法（排序后），供就绪自检与测试断言。
    pub fn implemented_methods(&self) -> Vec<&str> {
        let mut methods: Vec<&str> = self.handlers.keys().map(String::as_str).collect();
        methods.sort_unstable();
        methods
    }
}

pub fn envelope_ok(result: Value) -> Value {
    json!({ "ok": true, "result": result })
}

pub fn envelope_err(error: &BridgeError) -> Value {
    json!({
        "ok": false,
        "error": { "code": error.code, "message": error.message },
    })
}

/// 注册核心自带的最小方法集。
///
/// 业务方法（82→86 个）在 Phase 5 按域迁入；这里先给外壳一个可自检的入口，
/// 证明「调用 → 信封 → 解析」这条链路成立。
pub fn register_core_methods(dispatcher: &mut Dispatcher) {
    dispatcher.register("core.version", |_| {
        Ok(json!({
            "coreVersion": CORE_VERSION,
            "schemaVersion": SCHEMA_VERSION,
        }))
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 未知方法返回方法不存在信封() {
        let dispatcher = Dispatcher::new();
        let envelope = dispatcher.dispatch("app.info", None);
        assert_eq!(envelope["ok"], false);
        assert_eq!(envelope["error"]["code"], "METHOD_NOT_FOUND");
    }

    #[test]
    fn 成功结果使用统一信封并原样返回() {
        let mut dispatcher = Dispatcher::new();
        dispatcher.register("echo", |params| {
            Ok(params.cloned().unwrap_or(Value::Null))
        });
        let params = json!({ "value": 42 });
        let envelope = dispatcher.dispatch("echo", Some(&params));
        assert_eq!(envelope["ok"], true);
        assert_eq!(envelope["result"]["value"], 42);
    }

    #[test]
    fn 业务失败被编码为错误码() {
        let mut dispatcher = Dispatcher::new();
        dispatcher.register("fail", |_| Err(BridgeError::new("DENIED", "没有权限")));
        let envelope = dispatcher.dispatch("fail", None);
        assert_eq!(envelope["error"]["code"], "DENIED");
        assert_eq!(envelope["error"]["message"], "没有权限");
    }

    #[test]
    fn 核心版本方法包含协议与schema版本() {
        let mut dispatcher = Dispatcher::new();
        register_core_methods(&mut dispatcher);
        let envelope = dispatcher.dispatch("core.version", None);
        assert_eq!(envelope["result"]["schemaVersion"], SCHEMA_VERSION);
        assert_eq!(envelope["result"]["coreVersion"], CORE_VERSION);
        assert_eq!(dispatcher.implemented_methods(), vec!["core.version"]);
    }
}
