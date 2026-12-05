# LifeBoard 同步 Worker（Cloudflare Workers + R2）

给 LifeBoard 提供不依赖 WebDAV 服务的同步通道：一个 Worker 做鉴权与读写，R2 存快照对象。
远端布局与 WebDAV 通道完全一致，客户端只换「地址 + 鉴权头」。

## 部署

```bash
cd tools/cloudflare-sync-worker
npm install -g wrangler   # 或 npx wrangler
wrangler login

# 1. 建桶（名字与 wrangler.toml 的 bucket_name 一致）
wrangler r2 bucket create lifeboard-sync

# 2. 设置同步令牌（自己生成一串随机值，客户端填同一个）
wrangler secret put SYNC_TOKEN

# 3. 部署
wrangler deploy
```

部署完成后会得到形如 `https://lifeboard-sync.<子域>.workers.dev` 的地址。

## 客户端填写

在 LifeBoard「设置 → 多设备同步」里：

| 字段 | 值 |
|---|---|
| 通道 | Cloudflare |
| Worker 地址 | `https://lifeboard-sync.<子域>.workers.dev` |
| 空间名 | 自取，如 `my-lifeboard`；多台设备填同一个 |
| 同步令牌 | 与 `SYNC_TOKEN` 一致 |

实际对象路径：`/s/{空间名}/devices.json`、`/s/{空间名}/devices/{设备}.json.gz`、`/s/{空间名}/backups/{设备}.json.gz`。

## 接口

| 方法 | 说明 |
|---|---|
| `GET /s/{space}/{key}` | 读对象；不存在返回 404；返回 `ETag` |
| `HEAD /s/{space}/{key}` | 只取元数据与 `ETag` |
| `PUT /s/{space}/{key}` | 写对象；支持 `If-Match` / `If-None-Match`，不满足返回 412 |
| `OPTIONS` | CORS 预检 |

鉴权：`Authorization: Bearer <SYNC_TOKEN>`，缺失或错误返回 401，令牌不会出现在响应里。

## 手动验证

```bash
BASE=https://lifeboard-sync.<子域>.workers.dev
TOKEN=<你的令牌>

curl -i -X PUT "$BASE/s/demo/devices.json" \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/octet-stream' \
  --data '{"devices":[]}'

curl -i "$BASE/s/demo/devices.json" -H "Authorization: Bearer $TOKEN"

# 条件写：ETag 不匹配应返回 412
curl -i -X PUT "$BASE/s/demo/devices.json" \
  -H "Authorization: Bearer $TOKEN" \
  -H 'If-Match: "stale-etag"' \
  --data '{"devices":["x"]}'
```

## 注意

- 该目录只是部署源码，**不参与 App 构建与打包**。
- 令牌只放 `wrangler secret`，不要提交到仓库。
- Worker 限制请求体 32 MB；同步快照压缩后远小于此。
- R2 有免费额度，个人同步用量通常远低于限额。
