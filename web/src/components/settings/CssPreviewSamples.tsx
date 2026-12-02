/**
 * 预览分类与静态示例。
 *
 * 全部使用宿主真实类名（`lb-*`），因此用户 CSS 会原样作用在这些示例上。
 * 示例不接业务数据、不带交互，只是让用户看清按钮、卡片、表单等外观。
 */

export type PreviewCategory = 'overview' | 'buttons' | 'cards' | 'forms' | 'modal' | 'nodes'

export const PREVIEW_CATEGORIES: { id: PreviewCategory; label: string }[] = [
  { id: 'overview', label: '概览 / 导航' },
  { id: 'buttons', label: '按钮 / 胶囊' },
  { id: 'cards', label: '卡片 / 进度' },
  { id: 'forms', label: '表单 / 输入' },
  { id: 'modal', label: '弹窗 / 菜单' },
  { id: 'nodes', label: '插件节点' },
]

export function PreviewCatalog({ category }: { category: PreviewCategory }) {
  switch (category) {
    case 'overview':
      return <OverviewSample />
    case 'buttons':
      return <ButtonsSample />
    case 'cards':
      return <CardsSample />
    case 'forms':
      return <FormsSample />
    case 'modal':
      return <ModalSample />
    case 'nodes':
      return <NodesSample />
    default:
      return null
  }
}

function OverviewSample() {
  return (
    <div className="lb-shell" style={{ height: '100%', minHeight: 360 }}>
      <nav className="lb-nav">
        <div className="lb-brand">LifeBoard</div>
        <div className="lb-navlist">
          <button className="lb-navitem lb-navitem-active">面板</button>
          <button className="lb-navitem">趋势</button>
          <button className="lb-navitem">提醒</button>
          <button className="lb-navitem">插件</button>
          <button className="lb-navitem">设置</button>
        </div>
        <div className="lb-navactions">
          <span className="lb-taskring" />
        </div>
      </nav>
      <div className="lb-content">
        <div className="lb-card-head">
          <span className="lb-card-title">今天</span>
          <span className="lb-card-aside">10 月 24 日</span>
        </div>
        <div className="lb-grid">
          {['喝水', '阅读', '运动', '睡眠'].map((title, index) => (
            <div key={title} className={`lb-node-card lb-span-1${index === 3 ? ' lb-card-hidden' : ''}`}>
              <div className="lb-card-title">{title}</div>
              <div className="lb-card-muted">示例卡片内容</div>
              <div className="lb-progress" style={{ height: 6, marginTop: 10 }}>
                <div className="lb-progress-fill" style={{ width: `${40 + index * 15}%` }} />
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}

function ButtonsSample() {
  return (
    <div className="lb-node-column">
      <div className="lb-node-card">
        <div className="lb-node-title">按钮</div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 10 }}>
          <button className="lb-btn">普通按钮</button>
          <button className="lb-btn lb-btn-primary">主要按钮</button>
          <button className="lb-btn lb-btn-danger">危险按钮</button>
          <button className="lb-btn lb-btn-ghost">幽灵按钮</button>
          <button className="lb-btn lb-btn-mini">小号按钮</button>
        </div>
      </div>
      <div className="lb-node-card">
        <div className="lb-node-title">胶囊与开关</div>
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, marginTop: 10 }}>
          <button className="lb-chip">未选中</button>
          <button className="lb-chip lb-chip-active">已选中</button>
          <button className="lb-switch lb-switch-on">
            <span />
          </button>
          <button className="lb-switch">
            <span />
          </button>
        </div>
      </div>
      <div className="lb-node-card">
        <div className="lb-node-title">状态标记</div>
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, marginTop: 10 }}>
          <span className="lb-badge-ok">正常</span>
          <span className="lb-badge-error">异常</span>
          <span className="lb-pill">普通标签</span>
          <span className="lb-pill lb-pill-warn">提醒</span>
          <span className="lb-pill lb-pill-danger">危险</span>
        </div>
      </div>
    </div>
  )
}

function CardsSample() {
  return (
    <div className="lb-node-column">
      <div className="lb-node-card">
        <div className="lb-card-head">
          <span className="lb-card-title">习惯打卡</span>
          <span className="lb-card-aside">已完成 3/5</span>
        </div>
        <div className="lb-progress" style={{ height: 8 }}>
          <div className="lb-progress-fill" style={{ width: '60%' }} />
        </div>
        <div className="lb-score-row" style={{ marginTop: 10 }}>
          <span className="lb-score-value">8</span>
          <span className="lb-score-total">/ 10 分</span>
        </div>
      </div>

      <div className="lb-node-card">
        <div className="lb-node-title">今日任务</div>
        <div className="lb-taskrow">
          <div className="lb-taskrow-head">
            <span className="lb-task-done">✓</span>
            <span className="lb-task-title">早起</span>
            <span className="lb-badge-ok">完成</span>
          </div>
          <div className="lb-task-rule">07:00 - 08:00 · 每日</div>
        </div>
        <div className="lb-taskrow">
          <div className="lb-taskrow-head">
            <span className="lb-task-todo">○</span>
            <span className="lb-task-title">阅读 30 分钟</span>
            <span className="lb-badge-error">未完成</span>
          </div>
          <div className="lb-task-rule">21:00 前 · 工作日</div>
        </div>
      </div>

      <div className="lb-node-card">
        <div className="lb-card-title">近七天</div>
        <div className="lb-weekbars">
          {[3, 5, 2, 6, 4, 7, 5].map((value, index) => (
            <div key={index} className="lb-weekbar">
              <span className="lb-weekbar-value">{value}</span>
              <div className="lb-weekbar-track">
                <div className="lb-weekbar-fill" style={{ height: `${value * 10}%`, background: 'var(--primary)' }} />
              </div>
              <span className="lb-weekbar-label">{'一二三四五六日'[index]}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}

function FormsSample() {
  return (
    <div className="lb-node-card">
      <div className="lb-node-title">新建任务</div>
      <div className="lb-taskform" style={{ marginTop: 12 }}>
        <div className="lb-taskform-field">
          <span className="lb-taskform-label">任务名称</span>
          <input className="lb-input" defaultValue="每日阅读" />
        </div>
        <div className="lb-taskform-pair">
          <div className="lb-taskform-field">
            <span className="lb-taskform-label">开始时间</span>
            <input className="lb-input" defaultValue="21:00" />
          </div>
          <div className="lb-taskform-field">
            <span className="lb-taskform-label">结束时间</span>
            <input className="lb-input" defaultValue="21:30" />
          </div>
        </div>
        <div className="lb-node-input">
          <span className="lb-taskform-label">备注</span>
          <textarea className="lb-input" rows={3} defaultValue="睡前阅读，手机放远一点。" />
        </div>
        <div className="lb-node-select">
          <span className="lb-taskform-label">重复</span>
          <select className="lb-input">
            <option>每天</option>
            <option>工作日</option>
          </select>
        </div>
        <label className="lb-node-toggle">
          <input type="checkbox" defaultChecked /> 启用提醒
        </label>
        <div className="lb-taskform-actions">
          <button className="lb-btn lb-btn-primary">保存</button>
          <button className="lb-btn">取消</button>
        </div>
      </div>
    </div>
  )
}

function ModalSample() {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div className="lb-modal-card">
        <div className="lb-modal-head">
          <span className="lb-card-title">新建页签</span>
          <button className="lb-btn lb-btn-ghost">关闭</button>
        </div>
        <div className="lb-create-row">
          <input className="lb-input" placeholder="页签名称" />
          <button className="lb-btn lb-btn-primary">创建</button>
        </div>
        <div className="lb-modal-hint">页签用于把不同类型的卡片分开展示。</div>
        <div className="lb-modal-actions">
          <button className="lb-btn">取消</button>
          <button className="lb-btn lb-btn-primary">确定</button>
        </div>
      </div>

      <div className="lb-menu-wrap" style={{ alignSelf: 'flex-start' }}>
        <button className="lb-btn">更多操作</button>
        <div className="lb-menu" style={{ position: 'static', marginTop: 6 }}>
          <button className="lb-menu-item">编辑</button>
          <button className="lb-menu-item">重命名</button>
          <button className="lb-menu-item lb-menu-danger">删除</button>
        </div>
      </div>
    </div>
  )
}

function NodesSample() {
  return (
    <div className="lb-node-column">
      <div className="lb-node-card">
        <div className="lb-node-title">文字</div>
        <div className="lb-node-text">
          <div className="lb-node-text-title">今日总结</div>
          <div className="lb-node-body">完成了三件事，晚上留出半小时读书。</div>
          <div className="lb-node-caption">10 分钟前更新</div>
        </div>
      </div>

      <div className="lb-node-card">
        <div className="lb-node-title">列表</div>
        <div className="lb-node-list lb-node-list-separated">
          {['喝水 1.2L', '步数 6821', '睡眠 7 小时'].map((row) => (
            <div key={row} className="lb-node-list-row">
              <span>{row}</span>
              <span className="lb-node-hint">今天</span>
            </div>
          ))}
        </div>
      </div>

      <div className="lb-node-card">
        <div className="lb-node-title">表格</div>
        <div className="lb-node-table-wrap">
          <table className="lb-node-table">
            <thead>
              <tr>
                <th>日期</th>
                <th>步数</th>
                <th>睡眠</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>10-22</td>
                <td>7210</td>
                <td>7.2h</td>
              </tr>
              <tr>
                <td>10-23</td>
                <td>6821</td>
                <td>6.8h</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <div className="lb-node-card">
        <div className="lb-node-title">对话</div>
        <div className="lb-node-chat-group lb-chat-user">
          <div className="lb-chat-bubble">
            <div className="lb-chat-bubble-text">帮我看下今天的数据</div>
          </div>
        </div>
        <div className="lb-node-chat-group lb-chat-assistant">
          <div className="lb-chat-bubble">
            <div className="lb-chat-bubble-text">步数比昨天多了 400 步。</div>
          </div>
        </div>
      </div>

      <div className="lb-node-card">
        <div className="lb-node-title">指标</div>
        <div className="lb-kv">
          <div>
            <span>数据源</span>
            <span>小米健康</span>
          </div>
          <div>
            <span>更新时间</span>
            <span>10:24</span>
          </div>
        </div>
        <div className="lb-node-status" style={{ marginTop: 10 }}>
          <span className="lb-node-status-label">同步状态</span>
          <span className="lb-node-status-value lb-tone-ok">正常</span>
        </div>
      </div>
    </div>
  )
}
