/**
 * 账号实例的展示名。
 *
 * 同一插件下可能有重名账号（例如两个都登录成「老王」）。展示时给重名的
 * 追加序号，避免用户在卡片、选择器里分不清。入参必须来自同一个插件，
 * 不同插件之间的同名账号各算各的。
 */
export function disambiguateInstanceLabels(labels: string[]): string[] {
  const counts = new Map<string, number>()
  for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1)
  const seen = new Map<string, number>()
  return labels.map((label) => {
    if ((counts.get(label) ?? 0) <= 1) return label
    const index = (seen.get(label) ?? 0) + 1
    seen.set(label, index)
    return `${label} #${index}`
  })
}
