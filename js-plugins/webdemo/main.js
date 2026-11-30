/**
 * 网页卡片示例（M7）。
 *
 * 这个插件的界面全部由 `web/index.html` 自绘，节点树只作为**没有网页入口时**
 * 的回落内容存在。两项都保留，是为了让「有 web 目录 / 没 web 目录」两种包
 * 都能装、都能显示，而不是二选一。
 */

export async function fetch(date, ctx) {
  // 示例插件不采集数据；明确告诉宿主「这天没有记录」，而不是抛错
  return { status: 'empty', reason: '示例插件不采集数据' }
}

export async function detailUi(ctx) {
  return {
    type: 'column',
    card: true,
    title: '网页卡片示例',
    widget: { id: 'web', title: '网页卡片', size: 'large' },
    children: [
      { type: 'text', text: '这个插件使用 web/index.html 自绘界面。' },
      { type: 'text', text: '当前环境没有加载网页入口时，你看到的就是这段回落文案。', tone: 'MUTED' },
    ],
  }
}

export async function onAction(actionId, ctx) {
  return { type: 'showMessage', text: `示例插件已收到动作：${actionId}` }
}

export async function health() {
  return { status: 'healthy', message: '' }
}
