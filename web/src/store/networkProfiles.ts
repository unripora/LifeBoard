import { create } from 'zustand'
import { bridge } from '../bridge'

const key = 'pluginNetworkProfiles'
/** 旧 `cloudflare` 方案迁移为 `ech` 时补齐的公共 ECH 入口，与 Rust/Kotlin 保持一致。 */
const MIGRATED_ECH_QUERY_NAME = 'cloudflare-ech.com'

export const modes = {
  legacy: '沿用旧设置',
  system: '跟随系统代理',
  direct: '强制直连',
  ech: '直连 + DoH + ECH',
  manual: '手动 HTTP 代理',
} as const

export type Mode = keyof typeof modes
export type Profile = {
  id: string
  revision: number
  name: string
  mode: Mode
  host?: string
  port?: number
  dohUrl?: string
  echQueryName?: string
}
export type Profiles = {
  schema: 1
  profiles: Profile[]
  defaultId: string | null
  bindings: Record<string, string>
}

function validHost(host: string) {
  if (!host || host.length > 253) return false
  const labels = host.split('.')
  if (/^[0-9.]+$/.test(host)) {
    return labels.length === 4 && labels.every(x => /^(0|[1-9]\d{0,2})$/.test(x) && +x <= 255)
  }
  return labels.every(x => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(x)) &&
    !/^(?:0x[0-9a-f]*|\d+)$/i.test(labels[labels.length - 1])
}

function validEchQueryName(name: string) {
  return name.includes('.') && !/^[0-9.]+$/.test(name) && validHost(name)
}

function validate(data: Profiles) {
  if (data?.schema !== 1 || !Array.isArray(data.profiles) || !data.bindings ||
    typeof data.bindings !== 'object' || Array.isArray(data.bindings)) throw Error('网络方案配置格式不正确')
  const ids = new Set<string>()
  const names = new Set<string>()
  for (const p of data.profiles) {
    if (typeof p?.id !== 'string' || !p.id.trim() || ids.has(p.id) || !Number.isSafeInteger(p.revision) ||
      p.revision < 1 || p.revision > 2147483647 || typeof p.mode !== 'string' || !Object.prototype.hasOwnProperty.call(modes, p.mode)) {
      throw Error('方案编号、版本或连接方式不正确')
    }
    if (typeof p.name !== 'string' || !p.name.trim()) throw Error('请填写方案名称')
    if (names.has(p.name.trim())) throw Error('已有同名方案，请换个名称')
    if (p.mode === 'manual') {
      if (typeof p.host !== 'string' || !validHost(p.host)) throw Error('请输入主机名或 IPv4 地址，不要包含协议、端口或账号')
      if (typeof p.port !== 'number' || !Number.isInteger(p.port) || p.port < 1 || p.port > 65535) {
        throw Error('端口必须是 1 到 65535 之间的整数')
      }
    }
    if (p.mode !== 'ech' && (p.dohUrl !== undefined || p.echQueryName !== undefined)) {
      throw Error('只有直连 + DoH + ECH 方案可以填写 DoH 地址或公共 ECH 入口')
    }
    if (p.dohUrl !== undefined && typeof p.dohUrl !== 'string') throw Error('DoH 地址格式不正确')
    const dohUrl = typeof p.dohUrl === 'string' ? p.dohUrl.trim() : ''
    if (dohUrl) {
      if (dohUrl.length > 2048) throw Error('DoH 地址过长')
      let parsed: URL
      try {
        parsed = new URL(dohUrl)
      } catch {
        throw Error('DoH 地址格式不正确')
      }
      if (parsed.protocol !== 'https:' || parsed.username || parsed.password || !parsed.hostname) {
        throw Error('DoH 地址必须为 HTTPS 且不能包含账号密码')
      }
    }
    if (p.echQueryName !== undefined) {
      if (typeof p.echQueryName !== 'string') throw Error('公共 ECH 入口格式不正确')
      const echQueryName = p.echQueryName.trim()
      if (!echQueryName || !validEchQueryName(echQueryName)) {
        throw Error('公共 ECH 入口必须是不带协议与端口的域名')
      }
    }
    ids.add(p.id)
    names.add(p.name.trim())
  }
  if ((data.defaultId !== null && !ids.has(data.defaultId)) ||
    Object.entries(data.bindings).some(([plugin, id]) => !plugin.trim() || !ids.has(id))) {
    throw Error('默认方案或插件仍在引用该方案，请先重新分配')
  }
  return data
}

/** 读取旧配置时把 `cloudflare` 迁移为 `ech`，并丢弃已下线的上游代理字段。 */
function migrate(data: Profiles): Profiles {
  if (!Array.isArray(data?.profiles)) return data
  return {
    ...data,
    profiles: data.profiles.map(raw => {
      const p = { ...raw } as Profile & { upstreamHost?: unknown; upstreamPort?: unknown }
      delete p.upstreamHost
      delete p.upstreamPort
      if ((p.mode as string) === 'cloudflare') {
        p.mode = 'ech'
        if (p.echQueryName === undefined) p.echQueryName = MIGRATED_ECH_QUERY_NAME
      }
      return p
    }),
  }
}

export function parseProfiles(raw: string | null): Profiles {
  return raw === null ? { schema: 1, defaultId: null, profiles: [], bindings: {} } : validate(migrate(JSON.parse(raw)))
}

export function putProfile(data: Profiles, id: string | null, fields: {
  name: string; mode: Mode; host: string; port: string; dohUrl?: string; echQueryName?: string
}): Profiles {
  const old = data.profiles.find(p => p.id === id)
  if (id !== null && !old) throw Error('方案已删除，请重新读取')
  const profile: Profile = {
    id: id ?? `p${Array.from(crypto.getRandomValues(new Uint32Array(3)), n => n.toString(36)).join('-')}`,
    revision: (old?.revision ?? 0) + 1,
    name: fields.name.trim(), mode: fields.mode,
  }
  if (fields.mode === 'manual') {
    profile.host = fields.host.trim()
    profile.port = /^\d+$/.test(fields.port.trim()) ? Number(fields.port) : NaN
  }
  if (fields.mode === 'ech') {
    const dohUrl = (fields.dohUrl ?? '').trim()
    if (dohUrl) profile.dohUrl = dohUrl
    const echQueryName = (fields.echQueryName ?? '').trim()
    if (echQueryName) profile.echQueryName = echQueryName
  }
  return validate({ ...data, profiles: old
    ? data.profiles.map(p => p.id === id ? profile : p)
    : [...data.profiles, profile] })
}

export function selectProfile(data: Profiles, pluginId: string | null, id: string): Profiles {
  if (pluginId === null) return { ...data, defaultId: id || null }
  const bindings = { ...data.bindings }
  if (id) Object.defineProperty(bindings, pluginId, { value: id, enumerable: true, configurable: true, writable: true })
  else delete bindings[pluginId]
  return { ...data, bindings }
}

type Store = {
  data: Profiles | null
  busy: boolean
  error: string
  load: () => Promise<void>
  save: (change: (current: Profiles) => Profiles) => Promise<boolean>
}

const read = () => bridge.call('settings.get', { key })

// 全局页和插件页共用一把写锁。写前检查快照，写后回读，避免把失败的保存显示成已生效。
export const useNetworkProfiles = create<Store>((set, get) => ({
  data: null, busy: false, error: '',
  async load() {
    if (get().busy) return
    set({ busy: true, error: '', data: null })
    try {
      set({ data: parseProfiles(await read()) })
    } catch {
      set({ error: '读取网络方案失败，请检查配置后重试。原设置未被覆盖。' })
    } finally {
      set({ busy: false })
    }
  },
  async save(change) {
    const { data, busy } = get()
    if (!data || busy) return false
    set({ busy: true, error: '' })
    try {
      let next: Profiles
      try {
        next = validate(change(data))
      } catch (e) {
        set({ error: e instanceof Error ? e.message : '请检查方案内容' })
        return false
      }
      if (JSON.stringify(parseProfiles(await read())) !== JSON.stringify(data)) {
        set({ error: '其他页面已修改网络方案，请重新读取后再编辑。' })
        return false
      }
      const value = JSON.stringify(next)
      await bridge.call('settings.set', { key, value })
      if (await read() !== value) throw Error()
      set({ data: next })
      return true
    } catch {
      set({ error: '无法确认保存成功，请重新读取核对，或稍后重试。' })
      return false
    } finally {
      set({ busy: false })
    }
  },
}))
