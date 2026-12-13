# 04 · 导出函数契约

> 权威来源：`plugin-api/.../SourcePlugin.kt`、`js-plugins/types/plugin-contract.d.ts`

## 导出一览

| 导出 | 必需 | 说明 |
|---|---|---|
| `login(inputs?, options?)` | 是 | 多轮登录 |
| `logout()` | 是 | 清理凭据 |
| `authState()` | 是 | 登录态 |
| `fetch(date)` | 是 | 拉取指定日期数据 |
| `health()` | 是 | 健康度 |
| `detailUi()` | 否 | 详情页节点树；`null` 表示无自定义内容 |
| `onAction(actionId, value?)` | 否 | 详情页交互 |
| `sessionStart(config)` | 否 | 启动会话；必须**显式** `return true` |
| `sessionEvent(event)` | 否 | 投递会话事件 |
| `sessionStop()` | 否 | 结束会话，可能被重复调用 |
| `onUnload(options?)` | 否 | 卸载前尽力清理，见 [02-runtime](./02-runtime.md) |

## 共同约定

1. **不要抛异常**：异常会被宿主兜底成一句通用错误，用户看不到原因。
   失败请返回契约里的失败分支。
2. 返回值走 JSON 序列化；方法/`Map`/闭包**无法**被序列化。
3. 每次调用只处理一件事：一次调用长期不返回会堵住同插件的其它调用。

## 登录：多轮 + 意图

```js
export async function login(inputs, options) {
    const intent = options && options.intent;   // 'open' | 'submit' | 'restart' | 'abandon' | undefined
    ...
    return { type: 'needInput', prompt: '...', fields: [...] };
}
```

返回形态：

| 形态 | 含义 |
|---|---|
| `{ type: 'success' }` | 登录完成，凭据已写入 |
| `{ type: 'needInput', prompt, fields, captchaImage? }` | 还差用户输入 |
| `{ type: 'failure', message }` | 登录失败，`message` 直接展示 |

意图语义：

| intent | 何时传入 | 插件应做什么 |
|---|---|---|
| `open` | 用户打开登录入口 | **只读**：能恢复就展示恢复后的阶段；不提交、不清空 |
| `submit` | 用户填完提交 | 推进当前步骤 |
| `restart` | 用户点"重新输入账号" | 清理中间态，返回首轮 |
| `abandon` | 用户点"放弃登录" | 清理中间态；应答只确认清理，**不是**登录成功 |
| `undefined` | 旧宿主 | 保持旧语义（空表单 = 重新开始） |

**关闭表单不会传 `abandon`**：插件应保留中间态，等用户回来继续。
需要用 `requires: ["contract.loginIntent"]` 声明依赖；旧宿主不传 `options`。

## 采集结果

```js
return { status: 'success', metrics: [{ metricKey: 'STEPS', value: 5200 }] };
```

| status | 何时用 | 宿主处置 |
|---|---|---|
| `success` | 拿到数据 | 正常落库 |
| `empty` | **确定**服务端没有该日记录 | 不落库，显示原因 |
| `temporary` | 断网、超时、5xx、限流 | 退避重试，不判插件坏掉 |
| `authRequired` | 凭据失效 | 提示重新登录，不重试 |
| `failure` | 接口改了、格式不符 | 记不健康，不重试 |

三条硬规则：

1. **"不确定有没有"不能报 `empty`**——超时与解析失败一律 `temporary` 或 `failure`
2. `status` 拼错等于 `failure`，不会静默变成"今天没数据"
3. `retryAfterSeconds` 优先抄服务端的 `Retry-After`

失败分支可选带 `error` 对象（见 [05-errors](./05-errors.md)）：

```js
{ status: 'failure', message: '...', error: { code: 'UPSTREAM_CHANGED', message: '字段缺失' } }
```

不填时宿主按旧语义推断：`authRequired`→`AUTH_REQUIRED`、
`temporary`→`UPSTREAM_ERROR`、`failure`→`INTERNAL_ERROR`。

## 会话

- `sessionStart` 必须显式 `return true`：没写返回值不算成功——
  否则界面会进入一个永远收不到消息的空对话
- `sessionStop` 可能被重复调用，必须幂等
- 后台收发靠插件自己的循环 + `ctx.ws` 拉取模型，不要在一次调用里长等

## 卡片声明 `widget`（可添加到页签）

`detailUi()` 返回的节点树里，**只有 `column` 与 `chart` 节点**能声明卡片。
`widget.id` 相同即视为同一张卡；`card: true` 决定在页签里是否再画一层边框
（页签容器本身已有边框）。**两者要同时给**，否则要么选不到，要么卡片里套卡片。

```js
export function detailUi() {
  return {
    version: 1,
    root: {
      type: 'column',
      title: '阅读统计',
      widget: { id: 'reading-trend', title: '阅读趋势', size: 'large' }, // ← 卡片标识
      card: true,                                                         // ← 页签内再画边框
      children: [/* … */],
    },
  };
}
```

| 字段 | 说明 |
|---|---|
| `widget.id` | 卡片标识，同 id 即同一张卡；稳定的英文短横线命名 |
| `widget.title` | 添加卡片对话框里显示的名字 |
| `widget.size` | `small` / `medium` / `large`，决定页签里的默认占格 |
| `card` | 与 `widget` 一起给；页签容器已画边框，节点内不要重复「卡片套卡片」 |

- **一张卡 = 一个带 `widget` 的节点子树**。想拆成多张卡就拆成多个并列的顶层节点，
  不要在同一个节点里塞多套内容再指望用户选其中一部分。
- 宿主据此列清单：`SharedPluginWidgetsBackend.listWidgets()`（Android/桌面共用）
  → 调插件 `detailUi()`，**每个插件最多等 6 秒**。`detailUi` 里不要做网络请求，
  否则卡片清单会变空或超时。
- 桌面侧由 `src-tauri/src/plugins/widgets.rs` 转发同一份清单；Web 侧
  `AddCardDialog.tsx` 每次打开对话框都重新取一次，所以改完 `detailUi` 要重新打包插件。
- **内容随数据变的部分不要靠重新返回整棵树**：卡片节点内部用 `binding`（见 03-host-api），
  由宿主自己订阅数据重绘。
- 账号未就绪时**可以只返回一张引导卡**（不声明 `widget`），避免用户添加一张永远空着的卡；
  等用户填过配置再声明，清单会在下次打开对话框时刷新。
