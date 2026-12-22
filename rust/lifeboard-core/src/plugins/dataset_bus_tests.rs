//! 数据集总线的**双插件闭环**测试：真实 QuickJS 运行时 + 真实 SQLite。
//!
//! 与 `dataset_store` 的单测不同，这里走完整链路：
//!
//! ```text
//! provider JS  ctx.dataset.publish
//!      → CtxDispatcher 校验 manifest 声明
//!      → backend.dataset_publish → dataset_store
//! consumer JS  ctx.dataset.query
//!      → CtxDispatcher 校验 consumes 声明
//!      → backend.dataset_granted（按 provider 当前声明现算摘要）
//!      → backend.dataset_query → dataset_store
//! ```
//!
//! 只替换平台侧能力（凭据/文件），数据集存储与授权判定都走正式实现，
//! 避免「测试里自己写一套授权逻辑」导致与线上行为漂移。

use super::ctx::CtxBackend;
use super::dataset::{
    declaration_digest, DatasetGrantRequest, DatasetInfo, DatasetPublishRequest,
    DatasetPublishResult, DatasetQueryRequest, DatasetQueryResult,
};
use super::dataset_store;
use super::lifecycle::{PluginLifecycle, PluginRuntimePolicy};
use super::package::{PluginManifest, PluginPackage};
use super::runtime::PluginRuntime;
use crate::db::Db;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

/// 数据集后端：数据库共享，声明表由测试注入。
struct DatasetBackend {
    plugin_id: String,
    instance_id: String,
    db: Arc<Db>,
    /// provider 插件 id → 该插件声明的数据集（key, schema, 展示名）
    declarations: Arc<HashMap<String, Vec<(String, i64, Option<String>)>>>,
}

impl DatasetBackend {
    fn find_declaration(&self, provider: &str, key: &str) -> Option<(i64, Option<String>)> {
        self.declarations
            .get(provider)?
            .iter()
            .find(|(declared, _, _)| declared == key)
            .map(|(_, schema, name)| (*schema, name.clone()))
    }
}

impl CtxBackend for DatasetBackend {
    fn files_root(&self) -> Option<PathBuf> {
        None
    }

    fn instance_id(&self) -> String {
        self.instance_id.clone()
    }

    fn dataset_publish(&self, request: &DatasetPublishRequest) -> Result<DatasetPublishResult, String> {
        dataset_store::publish(&self.db, request)
    }

    fn dataset_query(&self, request: &DatasetQueryRequest) -> Result<Option<DatasetQueryResult>, String> {
        dataset_store::query(&self.db, request)
    }

    fn dataset_info(
        &self,
        provider_plugin_id: &str,
        provider_instance_id: &str,
        dataset_key: &str,
    ) -> Result<Option<DatasetInfo>, String> {
        dataset_store::info(&self.db, provider_plugin_id, provider_instance_id, dataset_key)
    }

    fn dataset_instances(&self, provider_plugin_id: &str, dataset_key: &str) -> Result<Vec<String>, String> {
        dataset_store::instances(&self.db, provider_plugin_id, dataset_key)
    }

    fn dataset_granted(&self, request: &DatasetGrantRequest) -> Result<bool, String> {
        let Some((schema, name)) = self.find_declaration(&request.provider_plugin_id, &request.dataset_key)
        else {
            return Ok(false);
        };
        if schema != request.schema_version {
            return Ok(false);
        }
        let digest = declaration_digest(
            &request.provider_plugin_id,
            &request.dataset_key,
            schema,
            name.as_deref(),
        );
        dataset_store::grant_is_valid(&self.db, request, &digest)
    }

    fn log(&self, _level: &str, _plugin_id: &str, _message: &str) {}
}

fn package(id: &str, manifest_extra: &str, script: &str) -> PluginPackage {
    let manifest = PluginManifest::parse(&format!(
        r#"{{"id":"{id}","name":"{id}","version":"1.0.0","entry":"main.js","lifecycle":"onDemand"{manifest_extra}}}"#
    ))
    .unwrap();
    PluginPackage {
        manifest,
        modules: vec![("main.js".to_string(), script.to_string())],
        content_hash: String::new(),
        manifest_digest: String::new(),
        manifest_json: String::new(),
        logo_data_uri: None,
    }
}

fn start(pkg: &PluginPackage, backend: DatasetBackend) -> PluginRuntime {
    PluginRuntime::start(
        pkg,
        Box::new(backend),
        None,
        PluginRuntimePolicy::declared(PluginLifecycle::OnDemand),
    )
    .expect("插件装载失败")
}

#[test]
fn 双插件发布授权读取与撤销闭环() {
    let path = std::env::temp_dir().join(format!(
        "lb-dataset-bus-{}-{}.db",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let _ = std::fs::remove_file(&path);
    let db = Arc::new(Db::open(&path).unwrap());

    let provider_id = "com.lifeboard.plugin.dataset.provider";
    let consumer_id = "com.lifeboard.plugin.dataset.consumer";
    let declarations = Arc::new(HashMap::from([(
        provider_id.to_string(),
        vec![("bills".to_string(), 1, Some("账单".to_string()))],
    )]));

    let provider_pkg = package(
        provider_id,
        r#","datasets":[{"key":"bills","schema":1,"displayName":"账单"}]"#,
        "export function run(){ \
            return ctx.dataset.publish({ key:'bills', schema:1, records:[ \
                { id:'b1', at:1, data:{ amount:18 } }, \
                { id:'b2', at:2, data:{ amount:20 } } \
            ] }); \
        }",
    );
    let provider = start(
        &provider_pkg,
        DatasetBackend {
            plugin_id: provider_id.to_string(),
            instance_id: "inst_1".to_string(),
            db: db.clone(),
            declarations: declarations.clone(),
        },
    );
    let published: serde_json::Value = serde_json::from_str(&provider.call("run", "[]", "t#publish").unwrap()).unwrap();
    assert_eq!(published["accepted"], 2);
    assert_eq!(published["lastSeq"], 2);

    let consumer_pkg = package(
        consumer_id,
        &format!(r#","consumes":[{{"provider":"{provider_id}","key":"bills","schema":1}}]"#),
        "export function run(){ \
            return ctx.dataset.query({ provider:'com.lifeboard.plugin.dataset.provider', \
                key:'bills', schema:1, afterSeq:0, limit:10 }); \
        }",
    );
    let consumer = start(
        &consumer_pkg,
        DatasetBackend {
            plugin_id: consumer_id.to_string(),
            instance_id: "inst_c".to_string(),
            db: db.clone(),
            declarations: declarations.clone(),
        },
    );

    // 未授权：必须是结构化错误，而不是空数组（宿主错误会以异常形式抛回 JS）
    let denied = consumer
        .call("run", "[]", "t#denied")
        .err()
        .expect("未授权应报错");
    assert!(denied.contains("DATASET_NOT_GRANTED"), "未授权应报错：{denied}");

    // 用户授权（宿主界面做的事）
    let digest = declaration_digest(provider_id, "bills", 1, Some("账单"));
    dataset_store::grant(
        &db,
        &super::dataset::DatasetGrantRecord {
            consumer_plugin_id: consumer_id.to_string(),
            provider_plugin_id: provider_id.to_string(),
            provider_instance_id: "inst_1".to_string(),
            dataset_key: "bills".to_string(),
            schema_version: 1,
            declaration_digest: digest.clone(),
            granted_at: 0,
        },
    )
    .unwrap();

    let page: serde_json::Value = serde_json::from_str(&consumer.call("run", "[]", "t#query").unwrap()).unwrap();
    assert_eq!(page["records"].as_array().unwrap().len(), 2);
    assert_eq!(page["nextSeq"], 2);
    assert_eq!(page["hasGap"], false);
    assert_eq!(page["providerInstanceId"], "inst_1");

    // 内容未变的重复发布不产生新 seq，消费者不会重复消费
    let again: serde_json::Value = serde_json::from_str(&provider.call("run", "[]", "t#again").unwrap()).unwrap();
    assert_eq!(again["accepted"], 0);
    assert_eq!(again["unchanged"], 2);
    assert_eq!(again["lastSeq"], 2);

    // 撤销后立刻恢复为未授权
    dataset_store::revoke(
        &db,
        &DatasetGrantRequest {
            consumer_plugin_id: consumer_id.to_string(),
            provider_plugin_id: provider_id.to_string(),
            provider_instance_id: "inst_1".to_string(),
            dataset_key: "bills".to_string(),
            schema_version: 1,
        },
    )
    .unwrap();
    let revoked = consumer
        .call("run", "[]", "t#revoked")
        .err()
        .expect("撤销后应拒绝");
    assert!(revoked.contains("DATASET_NOT_GRANTED"), "撤销后应拒绝：{revoked}");

    let _ = std::fs::remove_file(&path);
}
