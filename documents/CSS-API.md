# LifeBoard CSS API（稳定契约 v1）

> 面向「设置 → 自定义样式」的用户 CSS。
> 本文件是接口契约：**列出的令牌与类名只增不改**；未列出的 `lb-*` 属于内部实现，重构时可能调整。

## 一、稳定性等级

| 等级 | 范围 | 承诺 |
|------|------|------|
| 稳定 v1 | 本文列出的 CSS 变量与类名 | 不重命名、不删除；新增能力用新名字 |
| 内部 | 未列出的 `lb-*` 与所有 `lb-pv-*` 预览类 | 可能随重构调整 |
| 不可覆盖 | 插件 iframe 内部、ECharts canvas 内容 | CSS 无法生效 |
| 动态值 | 进度条宽度、图表高度等内联样式 | 不属于稳定接口 |

## 二、设计令牌（稳定 v1）

用户可直接覆盖 `:root` 上的变量：

| 变量 | 用途 |
|------|------|
| `--primary` / `--on-primary` | 主色、主按钮、选中态 |
| `--primary-container` / `--on-primary-container` | 浅色容器、导航选中 |
| `--secondary` / `--secondary-container` | 次要色 |
| `--tertiary` | 强调点 |
| `--background` / `--on-background` | 页面背景与正文 |
| `--surface` / `--on-surface` | 卡片表面与主文字 |
| `--surface-variant` / `--on-surface-variant` | 次级表面与次要文字 |
| `--outline` / `--outline-variant` | 边框与分割线 |
| `--error` / `--on-error` / `--error-container` | 错误态 |
| `--chart-1` … `--chart-5` | 图表系列色（canvas 由 JS 读取后绘制） |
| `--font-sans` | 全局字体 |
| `--radius-card` / `--radius-pill` | 卡片圆角、胶囊圆角 |
| `--topbar-height` | 桌面自绘顶栏高度（默认 `42px`） |
| `--topbar-card-size` | 桌面顶栏卡片高度（默认 `30px`） |

主题切换通过 `<html data-theme>` 与设置页的自定义配色生效；用户覆盖时建议写在 `:root`，必要时配合 `[data-theme="dark"]`。自定义配色只暴露 8 个基础色，其余令牌由宿主派生。

## 三、稳定类名（稳定 v1）

### 布局与导航

`lb-shell`、`lb-body`、`lb-nav`、`lb-brand`、`lb-brand-mark`、`lb-navlist`、`lb-navitem`、`lb-navitem-active`、`lb-nav-icon`、`lb-nav-initial`、`lb-nav-toggle`、`lb-content`、`lb-grid`、`lb-span-1`、`lb-span-2`、`lb-span-3`、`lb-span-4`、`lb-span-5`、`lb-span-6`、`lb-modal`、`lb-modal-card`、`lb-modal-head`、`lb-page-title`

### 桌面顶栏与窗口

`lb-topbar`、`lb-topbar-brand`、`lb-topbar-cards`、`lb-topbar-card`、`lb-topbar-card-icon`、`lb-topbar-card-value`、`lb-topbar-card-caption`、`lb-topbar-card-primary`、`lb-topbar-card-warning`、`lb-topbar-card-error`、`lb-window-controls`、`lb-window-btn`、`lb-window-btn-close`

补充说明：

- 这一段**只在 Windows 桌面（Tauri）渲染**。Android 不渲染顶栏，插件卡片改为常驻通知；浏览器 / Docker 等 Web 宿主也不渲染，header 由宿主自己绘制。
- 最小化 / 最大化 / 关闭就是普通按钮：`.lb-window-btn` 控制尺寸与配色，`.lb-window-btn-close` 单独控制关闭键的悬停色。
- `--topbar-height` 改高度会同时影响拖拽区与内容区起始位置；拖拽区（`data-tauri-drag-region`）只是属性，不提供可覆盖类名。
- `.lb-topbar-card` 由插件 `headerUi()` 驱动，尺寸走 `--topbar-card-size`；改宽度请用 `.lb-topbar-card`，不要依赖卡片内部结构（内部节点属于实现细节）。

### 面板瀑布流

面板页签的卡片网格使用 `react-grid-layout`，下列类名属于稳定 v1：

`lb-rgl-wrap`、`lb-rgl`、`lb-rglitem`、`lb-rgl-editing`

- `lb-rgl-wrap`：网格外层容器，负责测量宽度。
- `lb-rgl`：网格本体，行高 80px、间距 12px。
- `lb-rglitem`：单张卡片的槽位，卡片内容在槽位内滚动。
- `lb-rgl-editing`：编辑模式标记，用于只在该状态下改样式（如缩放把手）。

网格断点列数：`xxs 2` / `xs 3`（≥600px）/ `sm 4`（≥900px）/ `md 5`（≥1200px）/ `lg 6`（≥1600px）。`react-grid-item`、`react-resizable-handle` 等是库内部类，**不属于稳定契约**，可临时覆盖但可能随库升级变化。

旧版 `.lb-grid` / `.lb-span-1`…`.lb-span-6` 仍保留（组件预览与用户旧样式兼容），面板页本身已不再使用。

### 资源占用卡

`lb-resource-head`、`lb-resource-bars`、`lb-resource-bar`、`lb-resource-legend`、`lb-resource-pop`、`lb-resource-pop-head`、`lb-resource-broom`、`lb-resource-broom-busy`、`lb-resource-result`、`lb-resource-result-muted`、`lb-resource-group`、`lb-resource-group-title`、`lb-resource-row`、`lb-resource-hint`

- `lb-resource-bars` / `lb-resource-bar`：卡片总览的三段比例条。
- `lb-resource-pop`：无遮罩详情浮层，固定在视口，层级高于网格。
- `lb-resource-broom`：右上角扫帚按钮，`lb-resource-broom-busy` 为清理中状态。

### 顶栏卡片编辑

`lb-topbar-cards-editing`、`lb-topbar-slot`、`lb-topbar-slot-dragging`、`lb-topbar-slot-hidden`、`lb-topbar-grip`、`lb-topbar-tool`、`lb-topbar-tool-active`、`lb-topbar-edit`、`lb-topbar-edit-active`、`lb-topbar-card-memory`、`lb-topbar-card-delta`

- `lb-topbar-slot`：编辑态下每张卡的外层容器，包含拖拽把手与固定/隐藏按钮。
- `lb-topbar-slot-hidden`：已隐藏但仍在编辑态显示的卡片，半透明。
- `lb-topbar-card-memory`：顶栏内存卡，点击回收工作集。

### 图标

`lb-icon`、`lb-icon-mask`、`lb-icon-picker`、`lb-icon-picker-search`、`lb-icon-picker-grid`、`lb-icon-picker-item`、`lb-icon-picker-item-active`

### 任务浮层

`lb-taskpanel`、`lb-taskpanel-card`

### 按钮与控件

`lb-btn`、`lb-btn-primary`、`lb-btn-danger`、`lb-btn-ghost`、`lb-btn-mini`、`lb-btn-pill`、`lb-chip`、`lb-chip-active`、`lb-chiprow`、`lb-switch`、`lb-switch-on`、`lb-taskring`

### 卡片与状态

`lb-card`、`lb-node-card`、`lb-card-head`、`lb-card-title`、`lb-card-aside`、`lb-card-muted`、`lb-progress`、`lb-progress-fill`、`lb-progress-sm`、`lb-score-row`、`lb-score-value`、`lb-score-total`、`lb-badge-ok`、`lb-badge-error`、`lb-pill`、`lb-pill-warn`、`lb-pill-danger`、`lb-empty`

### 表单与输入

`lb-input`、`lb-field`、`lb-taskform`、`lb-taskform-field`、`lb-taskform-label`、`lb-taskform-pair`、`lb-taskform-actions`、`lb-node-input`、`lb-node-select`、`lb-node-slider`、`lb-node-toggle`、`lb-node-trigger`

### 弹窗与菜单

`lb-menu`、`lb-menu-item`、`lb-menu-danger`

### 列表与表格

`lb-node-list`、`lb-node-list-row`、`lb-node-list-separated`、`lb-node-table`、`lb-node-table-wrap`、`lb-kv`、`lb-windowrow`

### 插件列表与容器

`lb-plugin-list`、`lb-plugin-row`、`lb-plugin-main`、`lb-plugin-title`、`lb-plugin-actions`、`lb-frame`

### 插件节点（宿主渲染）

`lb-node-column`、`lb-node-text`、`lb-node-text-title`、`lb-node-body`、`lb-node-status`、`lb-node-status-label`、`lb-node-status-value`、`lb-node-progress`、`lb-node-progress-track`、`lb-node-progress-fill`、`lb-node-code`、`lb-node-image`

### 对话

`lb-node-chat`、`lb-chat-user`、`lb-chat-assistant`、`lb-chat-bubble`、`lb-chat-bubble-text`

### 设置页

`lb-subpage`、`lb-subpage-title`、`lb-settings-entry`、`lb-settings-entry-main`、`lb-settings-entry-title`、`lb-settings-entry-arrow`、`lb-settings-options`、`lb-settings-option`、`lb-settings-option-active`

### 任务

`lb-taskrow`、`lb-task-title`、`lb-task-done`、`lb-task-todo`、`lb-task-rule`

### 文本与布局工具

`lb-hint`、`lb-form-error`、`lb-muted-md`、`lb-error-md`、`lb-text-md`、`lb-text-sm`、`lb-text-strong`、`lb-text-primary`、`lb-text-error`、`lb-section-heading`、`lb-section-heading-lg`、`lb-link`

`lb-stack`、`lb-stack-2`、`lb-stack-sm`、`lb-stack-xs`、`lb-row`、`lb-row-wrap`、`lb-items-baseline`、`lb-grow`

`lb-mt-2`、`lb-mt-3`、`lb-mt-4`、`lb-mb-2`、`lb-mb-3`、`lb-my-2`、`lb-pt-2`、`lb-ml-2`

`lb-list-toggle`、`lb-metric-row`、`lb-metric-dot`、`lb-metric-dot-on`、`lb-rule-row`、`lb-rule-title`、`lb-textarea`、`lb-clamp-2`、`lb-divider-top`

`lb-stats-grid`、`lb-stat-cell`、`lb-stat-value`、`lb-chart-summary`、`lb-trend-bars`、`lb-trend-bar`

## 四、不能覆盖的部分

| 项 | 原因 |
|----|------|
| 插件 iframe 内部 | `sandbox` 隔离，独立文档，宿主 CSS 与变量都进不去 |
| ECharts 画布内容 | canvas 绘制，只有主色等通过变量读取，其余系列色写在 JS 里 |
| 组件内联动态值 | 进度宽度、拖拽位移、图表高度等由数据决定 |

## 五、变更规则

1. 本文件列出的令牌与类名**只增不改名、不删除**。
2. 需要改名时，先保留旧类名一个版本周期，并在本文档标注废弃。
3. 页面新增视觉样式优先复用上面的工具类；新增内联样式仅允许动态值。
4. 提交前运行 `npm run check:css-api`，校验本文档中的类名在 `theme.css` 中仍然存在。

## 六、校验

```powershell
cd web
npm run check:css-api
```

脚本读取本文件中的反引号类名，与 `web/src/theme/theme.css` 的定义比对，缺失即失败。
