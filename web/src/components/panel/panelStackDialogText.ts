/** 叠组管理弹窗的显示文案，单独保持纯数据以便单测。 */
export const STACK_DIALOG_TEXT = {
  close: '关闭',
  dismantle: '拆出并散叠',
  detach: '移出',
  done: '完成',
}

/** 两张时拆出即散叠；三张及以上移出后余下仍叠放。 */
export function stackDialogHandle(title: string, count: number): string {
  return count > 2 ? `${STACK_DIALOG_TEXT.detach} ${title}` : `${STACK_DIALOG_TEXT.dismantle} ${title}`
}
