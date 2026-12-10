import type { PluginNodeDto } from '../bridge/types'

/** 插件声明的一个详情页页签 */
export interface PluginTabDef {
  /** 仅用于前端切换与 React key：插件给了 id 就用，否则按出现顺序兜底 */
  key: string
  /** 页签标题；插件没写时用「页签 N」兜底 */
  title: string
  /** 该页签的顶层节点；宿主按「一块一张卡」逐块渲染 */
  nodes: PluginNodeDto[]
}

export interface PluginContentSplit {
  /** 留在「插件」页的内容；null 表示没有剩余内容 */
  rest: PluginNodeDto | null
  /** 插件自己声明的页签，按声明顺序 */
  tabs: PluginTabDef[]
}

/** 页签节点的 type 标识：与 `detailUi` 契约保持一致（只能新增，不能改名） */
const TABS_TYPE = 'tabs'

/**
 * 从插件节点树里拆出页签声明。
 *
 * ## 约定
 *
 * - `tabs` 的直接子节点各是一个页签；
 * - 子节点是 `column` 时取它的 `title` 作页签名、`children` 作内容；
 *   其它节点用自身 `title` 或「页签 N」兜底，自身作为内容；
 * - `tabs` 可以出现在根，也可以作为根 `column` 的一个直接子节点。
 *
 * 除页签声明外的根节点继续留在「插件」页；根本身就是 `tabs` 时没有剩余内容。
 * 旧插件没有 `tabs` 节点，`rest` 原样返回，行为与改造前一致。
 */
export function splitPluginTabs(root: PluginNodeDto | null | undefined): PluginContentSplit {
  if (!root) return { rest: null, tabs: [] }

  if (root.type === TABS_TYPE) {
    const tabs: PluginTabDef[] = []
    collectTabs(root, tabs)
    return { rest: null, tabs }
  }

  if (root.type === 'column' && root.children?.length) {
    const tabs: PluginTabDef[] = []
    const rest: PluginNodeDto[] = []
    for (const child of root.children) {
      if (child.type === TABS_TYPE) collectTabs(child, tabs)
      else rest.push(child)
    }
    if (tabs.length === 0) return { rest: root, tabs: [] }
    return {
      rest: rest.length ? { ...root, children: rest } : null,
      tabs,
    }
  }

  return { rest: root, tabs: [] }
}

/** 按出现顺序追加页签；key 与兜底标题都用全局序号，避免多个 tabs 容器撞车 */
function collectTabs(node: PluginNodeDto, out: PluginTabDef[]) {
  for (const child of node.children ?? []) {
    const index = out.length
    out.push({
      key: child.id ?? `tab-${index}`,
      title: child.title?.trim() || `页签 ${index + 1}`,
      nodes: child.type === 'column' ? child.children ?? [] : [child],
    })
  }
}
