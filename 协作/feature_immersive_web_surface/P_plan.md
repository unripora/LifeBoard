# P 计划：双端沉浸式 Web 能力

## WBS

| ID | 任务 | 主要落点 | 产出 | 状态 |
|----|------|----------|------|------|
| M0.1 | manifest 增加 `permissions` 与校验 | `shared/.../js/JsPluginManifest.kt` | 三个权限名，缺省为空 | 🔵 |
| M0.2 | 权限透传与展示 | 插件 DTO、详情页 | 可查看/撤销授权 | 🔵 |
| M0.3 | iframe 协议扩展 | `web/src/plugin-iframe/protocol.ts` | `surface.*` / `session.*` / `media.*` | 🔵 |
| M1.1 | 全屏覆盖层 | `web/src/plugin-iframe/SurfaceHost.tsx`（新增） | 进入/退出、单实例、Esc | 🔵 |
| M1.2 | Windows 沉浸模式 | `src-tauri/src/main.rs`、`commands.rs` | 全屏、去边框、恢复 | 🔵 |
| M1.3 | Android 沉浸模式 | `app/.../WebShellActivity.kt` | 隐藏系统栏、返回键退出 | 🔵 |
| M2.1 | 会话状态 | `shared/.../session/*`、web store | foreground/collapsed/closed | 🔵 |
| M2.2 | 折叠与恢复 | SurfaceHost + 壳 | 销毁页面、保留无头会话 | 🔵 |
| M2.3 | 边缘书签 | `web/.../SurfaceBookmark.tsx`（新增） | 拖动、位置持久化、恢复/停止 | 🔵 |
| M2.4 | 测试夹具 | `tmp/fixture_surface_plugin/` | 全屏 + 折叠 + 后台会话模拟 | 🔵 |
| M2.5 | 桌面独立窗口（可选） | `surface.html`、Tauri 窗口 | 仅决策门通过后做 | 🔵 |
| M3.1 | Android 音频引擎 | `app` 模块 + Media3 | 播放/暂停/seek/切歌 | 🔵 |
| M3.2 | Android 媒体会话 | `MediaSessionService` + 通知 | 锁屏、蓝牙、音频焦点 | 🔵 |
| M3.3 | 曲目解析回调 | 插件运行时 | `resolveTrack` 续期 | 🔵 |
| M4.1 | Windows 音频引擎 | `rust/lifeboard-core` | symphonia + cpal | 🔵 |
| M4.2 | Windows 媒体集成 | Tauri 壳 | 媒体键、托盘控制 | 🔵 |
| M5.1 | 双端回归 | 全量测试 | 旧插件不受影响 | 🔵 |
| M5.2 | 验收与 R2 | 文档 | DoD 全过、MasterPlan 回写 | 🔵 |

## 里程碑与门槛

### M0 契约与权限

- 权限名：`surface.fullscreen`、`session.background`、`media.background`。
- 未声明 / 未授权 / 宿主不支持，三种失败各有可读原因。
- 首次调用弹确认，按插件记忆；详情页可撤销。

### M1 双端全屏 Surface

- 覆盖整个应用界面，无宿主导航。
- Windows：全屏/去边框/Esc；Android：隐藏系统栏/返回键。
- 单插件单实例；重复进入返回已有会话。
- 退出后 iframe 卸载、消息监听解绑。

### M2 会话与书签

- `collapse` 销毁页面，保留插件无头运行时与会话状态。
- 右侧书签可拖动、位置持久化、点击恢复、长按停止。
- 无媒体任务时折叠增量目标 ≤ 5MB。
- 夹具用一个“后台任务型插件”验证折叠/恢复，不依赖音频。

**决策门**：若折叠内存不可接受，才启动 M2.5 桌面独立窗口。

### M3 Android 后台音频

- Media3/ExoPlayer 播放，`MediaSessionService` 提供通知、锁屏、蓝牙、音频焦点。
- 前台服务类型 `mediaPlayback`，补 Android 13+ 通知权限。
- 插件 `resolveTrack` 在地址过期时续期；会话保留插件运行时。
- 验收：折叠后继续播放；切歌、暂停、seek、耳机键正常；停止后引擎释放。

### M4 Windows 后台音频

- Rust 音频栈：symphonia 解码 + cpal 输出；先支持 MP3/AAC/FLAC/Opus。
- 系统媒体键与托盘控制；窗口隐藏到托盘时继续播放。
- 同一份 `media.*` 契约，不另起语义。
- 验收：折叠/隐藏后继续播放；媒体键可控；停止后释放。

### M5 回归与验收

- 旧插件详情页/节点页行为不变。
- 未声明权限的插件完全不受影响。
- 双端各跑一次完整链路。

## DoD（验收标准）

- [ ] 双端都能：进入全屏 → 折叠 → 恢复 → 停止。
- [ ] 书签可拖动、位置持久化、恢复/停止可用；后台状态有通知/托盘入口。
- [ ] Android 折叠后音频继续，通知/锁屏/蓝牙键可用，音频焦点正确。
- [ ] Windows 折叠/隐藏到托盘后音频继续，媒体键可用。
- [ ] 折叠无媒体 ≤ 5MB；播放中 10–30MB；停止回落到基线附近。
- [ ] 连续 20 次进入/折叠/恢复/停止无泄漏、无黑屏、无白屏。
- [ ] 未声明 / 未授权 / 不支持三种失败文案可读。
- [ ] iframe 不能访问宿主 DOM、localStorage、cookie。
- [ ] 现有测试通过；无权限插件回归通过。
- [ ] `index.md`、`R2_review.md`、MasterPlan 已同步。

## 风险与回滚

| 风险 | 预案 |
|---|---|
| 音频拖慢整体 | M2 后设门槛；先 Android 后 Windows |
| 两端契约漂移 | 先定 `media.*`，再做实现 |
| Android 前台服务被 ROM 杀 | 前台服务 + 通知；如实说明不保证 |
| Windows 音频栈格式覆盖不足 | 先列支持清单，不支持给可读降级 |
| 独立窗口拿不到桥 | 决策门；按窗口白名单或主窗转发 |
| 书签在后台不可见 | 通知/托盘双入口，不承诺跨应用悬浮 |

**回滚**：能力全部增量。移除 `permissions` 解析与 `surface/session/media` 白名单即可回到现状；无数据库迁移、无插件格式破坏。

## 明确不做

- Docker / Folia 集成。
- 跨设备同步与进度续接。
- 系统级跨应用悬浮窗。
- 车载 / CarPlay / Android Auto。
- iOS / macOS / Linux。
