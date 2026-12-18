import { useEffect, useState } from 'react'
import { bridge } from '../../bridge'
import type { SurfaceCertStatusDto } from '../../bridge/types'
import { modes, putProfile, selectProfile, useNetworkProfiles, type Mode, type Profile, type Profiles } from '../../store/networkProfiles'
import { hasDesktopShell } from '../../surface/desktopSite'
import { hasAndroidShell } from '../../surface/platform'
import { Card } from '../Card'
import { SubPage } from './SubPage'

function Scope() {
  return <p className="lb-hint lb-mt-2">普通 HTTP 请求使用所选方案。Windows 沉浸页支持旧设置、跟随系统、直连、手动代理与「直连 + DoH + ECH」本地 MITM 代理（需先安装本地 CA；Cloudflare 验证需在页面里手动完成；方案变更后需关闭旧页面再打开）；Android 外站沉浸页在独立进程按方案运行（需设备 WebView 支持代理设置），插件包内页仅沿用系统/旧设置；后台页面取数暂不支持独立方案。DoH 使用标准 RFC 8484 二进制格式（application/dns-message）。</p>
}

function Status() {
  const { busy, error, load } = useNetworkProfiles()
  return error ? <div className="lb-form-error" role="alert">
    {error} <button className="lb-btn lb-btn-ghost" disabled={busy} onClick={() => void load()}>重新读取</button>
  </div> : busy ? <p role="status" className="lb-hint">正在读写网络方案…</p> : null
}

/**
 * 沉浸页 ECH 代理的每设备 CA。
 *
 * Windows 安装到当前用户根证书库；Android 11+ 需导出到下载目录后由用户在系统设置手动安装。
 * 安装后 WebView 可验证本地 MITM 证书链，Chromium 才会正常读写 HTTP 磁盘缓存；未安装时仍可
 * 通过证书错误回调继续访问，但 Chromium 会跳过缓存，页面资源每次都要重下。
 */
function SurfaceCertificate() {
  const desktop = hasDesktopShell()
  const android = hasAndroidShell()
  const [status, setStatus] = useState<SurfaceCertStatusDto | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function refresh() {
    try {
      setStatus(await bridge.call('surface.cert.status', undefined))
      setError('')
    } catch {
      setError('读取本地 CA 状态失败')
    }
  }

  useEffect(() => {
    if (desktop || android) void refresh()
  }, [desktop, android])

  async function run(method: 'surface.cert.install' | 'surface.cert.uninstall') {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      setStatus(await bridge.call(method, undefined))
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '证书操作失败')
    } finally {
      setBusy(false)
    }
  }

  if (!desktop && !android) return null
  if (android) {
    const installed = status?.installed === true
    return <div className="lb-mt-2">
      <p className="lb-section-heading">沉浸页本地 CA</p>
      <p className="lb-hint">
        「直连 + DoH + ECH」的沉浸页由本机 MITM 代理按浏览器指纹重新出站。安装 LifeBoard
        生成的每设备 CA 后，WebView 可直接验证本地证书链并正常使用 HTTP 磁盘缓存；未安装时
        WebView 会在证书错误回调里放行，但 Chromium 不会缓存该站点的资源，每次进入与返回页面
        都会重新下载图片和脚本。私钥只保存在本机应用私有目录，不会上传。
      </p>
      <p className="lb-hint" role="status">
        {status
          ? installed
            ? '每设备 CA 已安装到系统用户凭据'
            : status.generated
              ? '每设备 CA 已就绪，但尚未安装到系统（建议安装以启用 WebView 缓存）'
              : '首次打开 ECH 沉浸页时自动生成每设备 CA'
          : '正在读取…'}
      </p>
      {status?.thumbprint && <p className="lb-hint">SHA-1 指纹：{status.thumbprint}</p>}
      <div className="lb-row lb-mt-2">
        <button className="lb-btn lb-btn-primary" disabled={busy || installed}
          onClick={() => void run('surface.cert.install')}>
          {installed ? '已安装' : '导出并安装本地 CA'}
        </button>
        <button className="lb-btn lb-btn-ghost" disabled={busy} onClick={() => void refresh()}>
          刷新状态
        </button>
      </div>
      {!installed && (
        <p className="lb-hint">
          点击后会导出「下载/LifeBoard-ECH-CA.crt」并打开系统安全设置；请进入
          「加密与凭据 → 安装证书 → CA 证书」选择该文件，按系统提示确认。安装后回到这里点
          「刷新状态」确认生效（部分机型需重启应用或重新打开沉浸页）。
        </p>
      )}
      {error && <p className="lb-form-error" role="alert">{error}</p>}
    </div>
  }
  const installed = status?.installed === true
  return <div className="lb-mt-2">
    <p className="lb-section-heading">沉浸页本地 CA</p>
    <p className="lb-hint">
      「直连 + DoH + ECH」的沉浸页由本机 MITM 代理重新按浏览器指纹出站，浏览器必须信任
      LifeBoard 生成的每设备 CA。私钥用 DPAPI 加密且只保存在本机应用私有目录，不会上传；
      证书只在点击「安装」时写入当前用户根证书存储，可随时卸载。
    </p>
    <p className="lb-hint" role="status">
      {status ? (installed
        ? '已安装到「当前用户 → 受信任的根证书颁发机构」'
        : '未安装') : '正在读取…'}
    </p>
    {status?.thumbprint && <p className="lb-hint">SHA-1 指纹：{status.thumbprint}</p>}
    <div className="lb-row lb-mt-2">
      <button className="lb-btn lb-btn-primary" disabled={busy || installed}
        onClick={() => void run('surface.cert.install')}>安装到当前用户</button>
      <button className="lb-btn lb-btn-ghost" disabled={busy || !installed}
        onClick={() => void run('surface.cert.uninstall')}>卸载</button>
    </div>
    <p className="lb-hint">
      点击「安装」后 Windows 会弹出「安全警告」，请点「是」；证书会出现在「当前用户 → 受信任的根证书颁发机构」，可在此随时卸载。不安装时 ECH 方案的沉浸页会提示先安装 CA。
    </p>
    {busy && <p className="lb-hint" role="status">
      正在等待系统确认…请在弹窗里点「是」。
    </p>}
    {error && <p className="lb-form-error" role="alert">{error}</p>}
  </div>
}

/** 按入口列出当前支持情况，避免把普通 HTTP 已生效误解为沉浸页同样生效。 */
function EntryStatus({ profile }: { profile?: Profile }) {
  const desktop = hasDesktopShell()
  const android = hasAndroidShell()
  const mode = profile?.mode
  const http = profile
    ? '普通 HTTP 请求：立即生效（后续请求使用所选方案）'
    : '普通 HTTP 请求：沿用旧设置（未启用新方案）'
  const browser = desktop
    ? !profile
      ? 'Windows 沉浸页：沿用旧浏览器代理（浏览数据按插件隔离）'
      : mode === 'ech'
        ? 'Windows 沉浸页：支持（DoH + ECH 走本地 MITM 代理，需已安装本地 CA；Cloudflare 验证需手动完成；新建或重新打开页面时生效，旧页面保持原方案）'
        : 'Windows 沉浸页：支持（使用所选浏览器代理，新建或重新打开页面时生效，旧页面保持原方案）'
    : android
      ? mode === 'ech'
        ? 'Android 沉浸页：外站页使用本地 MITM 代理（由 WebView 证书回调校验本机 CA，无需安装系统证书；需 WebView 支持代理设置）；插件包内页不支持该方案'
        : 'Android 沉浸页：外站页在独立进程使用所选方案（需 WebView 支持代理设置）；插件包内页仅沿用系统/旧设置'
      : '沉浸页：当前环境不支持'
  return <div className="lb-mt-2">
    <p className="lb-hint">{http}</p>
    <p className="lb-hint">{browser}</p>
    <p className="lb-hint">后台页面取数：暂不支持独立方案</p>
  </div>
}

const HTTP_ENABLED_KEY = 'pluginNetworkHttpEnabled'
const SURFACE_ENABLED_KEY = 'pluginNetworkSurfaceEnabled'

/** 发布开关：关闭后保留方案配置，但对应入口回到旧路线。 */
function ReleaseSwitches() {
  const [httpEnabled, setHttpEnabled] = useState<boolean | null>(null)
  const [surfaceEnabled, setSurfaceEnabled] = useState<boolean | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let alive = true
    void (async () => {
      try {
        const [http, surface] = await Promise.all([
          bridge.call('settings.get', { key: HTTP_ENABLED_KEY }),
          bridge.call('settings.get', { key: SURFACE_ENABLED_KEY }),
        ])
        if (!alive) return
        setHttpEnabled(http !== 'false')
        setSurfaceEnabled(surface !== 'false')
      } catch {
        if (alive) setError('读取发布开关失败')
      }
    })()
    return () => { alive = false }
  }, [])

  async function toggle(key: string, next: boolean, apply: (value: boolean) => void) {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const value = next ? 'true' : 'false'
      await bridge.call('settings.set', { key, value })
      if (await bridge.call('settings.get', { key }) !== value) throw new Error()
      apply(next)
      if (key === SURFACE_ENABLED_KEY && !next) {
        // 回退沉浸页策略时关闭仍在运行的页面，释放其代理与浏览器环境
        await bridge.call('surface.container.close', undefined).catch(() => undefined)
      }
    } catch {
      setError('发布开关保存失败，原设置未确认生效')
    } finally {
      setBusy(false)
    }
  }

  if (httpEnabled === null || surfaceEnabled === null) {
    return error ? <p className="lb-form-error" role="alert">{error}</p> : null
  }
  return <div className="lb-mt-2">
    <p className="lb-section-heading">发布开关</p>
    <label className="lb-row">
      <input type="checkbox" checked={httpEnabled} disabled={busy}
        onChange={event => void toggle(HTTP_ENABLED_KEY, event.target.checked, setHttpEnabled)} />
      <span>启用插件 HTTP 网络方案</span>
    </label>
    <label className="lb-row">
      <input type="checkbox" checked={surfaceEnabled} disabled={busy}
        onChange={event => void toggle(SURFACE_ENABLED_KEY, event.target.checked, setSurfaceEnabled)} />
      <span>启用沉浸页网络方案</span>
    </label>
    <p className="lb-hint">关闭后已保存的方案仍保留，对应入口暂时回到旧代理逻辑；重新打开后恢复使用。</p>
    {error && <p className="lb-form-error" role="alert">{error}</p>}
  </div>
}

function NetworkDiagnostics({ pluginId }: { pluginId: string | null }) {
  const [host, setHost] = useState('example.com')
  const [url, setUrl] = useState('https://example.com/')
  const [result, setResult] = useState('')
  const [busy, setBusy] = useState(false)

  async function run(kind: 'dns' | 'http') {
    if (busy) return
    setBusy(true)
    setResult('')
    try {
      const data = await bridge.call('network.diagnose', kind === 'dns'
        ? { kind, pluginId: pluginId ?? '', host }
        : { kind, pluginId: pluginId ?? '', url })
      const parts: string[] = []
      if (!data.ok) {
        parts.push(`失败（${data.errorKind ?? 'unknown'}）`)
      } else if (kind === 'dns') {
        parts.push(`成功 · 解析结果 ${data.addressCount ?? 0} 条`)
      } else {
        parts.push(`成功 · HTTP ${data.status ?? '-'}`)
      }
      parts.push(`${data.durationMs} ms`)
      parts.push(data.profileId ? `方案 ${data.profileId} · 版本 ${data.profileRevision ?? '-'}` : '旧设置')
      setResult(`${kind === 'dns' ? 'DNS' : 'HTTP'}：${parts.join(' · ')}`)
    } catch {
      setResult(`${kind === 'dns' ? 'DNS' : 'HTTP'}：测试失败`)
    } finally {
      setBusy(false)
    }
  }

  return <div className="lb-mt-2">
    <p className="lb-section-heading">分项诊断</p>
    <label className="lb-field">
      <span>DNS 测试域名</span>
      <input className="lb-input" value={host} disabled={busy} onChange={event => setHost(event.target.value)} />
    </label>
    <button className="lb-btn" disabled={busy} onClick={() => void run('dns')}>测试 DNS 解析</button>
    <label className="lb-field lb-mt-2">
      <span>HTTP 测试地址</span>
      <input className="lb-input" value={url} disabled={busy} onChange={event => setUrl(event.target.value)} />
    </label>
    <button className="lb-btn" disabled={busy} onClick={() => void run('http')}>测试 HTTP 请求</button>
    {result && <p className="lb-hint" role="status">{result}</p>}
    <p className="lb-hint">只显示错误类别、耗时、状态和方案版本，不记录 URL、域名、正文或登录数据。页面导航与页面取数需在已打开的沉浸页中验证。</p>
  </div>
}

function Picker({ data, pluginId }: { data: Profiles; pluginId: string | null }) {
  const { busy, save } = useNetworkProfiles()
  const fallback = data.profiles.find(p => p.id === data.defaultId)
  const selected = pluginId === null ? data.defaultId :
    Object.prototype.hasOwnProperty.call(data.bindings, pluginId) ? data.bindings[pluginId] : null
  const current = data.profiles.find(p => p.id === selected) ?? fallback
  return <>
    <label className="lb-field lb-mt-2">
      <span>{pluginId === null ? '默认 HTTP 方案' : 'HTTP 网络方案（本插件所有账号）'}</span>
      <select className="lb-input" value={selected ?? ''} disabled={busy || !data.profiles.length}
        onChange={event => {
          const id = event.target.value
          void save(state => selectProfile(state, pluginId, id))
        }}>
        <option value="">{pluginId === null ? '沿用旧设置' : `继承默认（${fallback?.name ?? '沿用旧设置'}）`}</option>
        {data.profiles.map(p => <option key={p.id} value={p.id}>{p.name} · {modes[p.mode]}</option>)}
      </select>
    </label>
    {current && <p className="lb-hint">已选方案：{current.name} · 版本 {current.revision} · {modes[current.mode]}</p>}
    <EntryStatus profile={current} />
    <NetworkDiagnostics pluginId={pluginId} />
    {current && current.mode !== 'ech' && current.mode !== 'legacy' && (
      <p className="lb-hint">如果插件明确要求使用 ECH 解析，该请求会因方案冲突而失败。</p>
    )}
  </>
}

export function PluginProfilePicker({ pluginId }: { pluginId: string }) {
  const { data, load } = useNetworkProfiles()
  useEffect(() => { void load() }, [load])
  return <div className="lb-mt-2">
    {data && <Picker data={data} pluginId={pluginId} />}
    {data && !data.profiles.length && <p className="lb-hint">请先到「设置 → 插件 HTTP 网络方案」新建方案。</p>}
    <Scope />
    <Status />
  </div>
}

function Editor({ profile, close }: { profile?: Profile; close: () => void }) {
  const { busy, save } = useNetworkProfiles()
  const [name, setName] = useState(profile?.name ?? '')
  const [mode, setMode] = useState<Mode>(profile?.mode ?? 'direct')
  const [host, setHost] = useState(profile?.host ?? '')
  const [port, setPort] = useState(String(profile?.port ?? ''))
  const [dohUrl, setDohUrl] = useState(profile?.dohUrl ?? '')
  const [echQueryName, setEchQueryName] = useState(profile?.echQueryName ?? '')
  return <Card>
    <form className="lb-stack" onSubmit={event => {
      event.preventDefault()
      void save(data => putProfile(data, profile?.id ?? null, {
        name, mode, host, port, dohUrl, echQueryName,
      }))
        .then(ok => { if (ok) close() })
    }}>
      <div className="lb-section-heading">{profile ? '编辑方案' : '新建方案'}</div>
      <label className="lb-field"><span>方案名称</span>
        <input className="lb-input" required value={name} disabled={busy} onChange={e => setName(e.target.value)} />
      </label>
      <label className="lb-field"><span>连接方式</span>
        <select className="lb-input" value={mode} disabled={busy} onChange={e => setMode(e.target.value as Mode)}>
          {Object.entries(modes).map(([value, title]) => <option key={value} value={value}>{title}</option>)}
        </select>
      </label>
      {mode === 'manual' && <>
        <p className="lb-hint">仅支持无需账号密码的 HTTP 代理。域名由代理端解析。</p>
        <label className="lb-field"><span>主机名或 IPv4 地址</span>
          <input className="lb-input" required value={host} disabled={busy} placeholder="127.0.0.1" onChange={e => setHost(e.target.value)} />
        </label>
        <label className="lb-field"><span>端口（1–65535）</span>
          <input className="lb-input" required inputMode="numeric" value={port} disabled={busy} onChange={e => setPort(e.target.value)} />
        </label>
      </>}
      {mode === 'ech' && <p className="lb-hint">通过所选 DoH 查询 HTTPS 记录取得 ECH 配置，再按浏览器指纹重新出站，可绕开按 SNI 的 TLS 阻断。作用于本方案绑定的插件 HTTP 与沉浸页；Windows 沉浸页通过本地 MITM 代理使用该方案，需先安装本地 CA；Android 沉浸页由 WebView 证书回调校验本机 CA，无需安装系统证书；Cloudflare 验证需在页面里手动完成。</p>}
      {mode === 'ech' && <label className="lb-field"><span>DoH 地址（必填，RFC 8484 标准 DoH）</span>
        <input className="lb-input" required value={dohUrl} disabled={busy}
          placeholder="https://dns.example/dns-query"
          onChange={e => setDohUrl(e.target.value)} />
      </label>}
      {mode === 'ech' && <label className="lb-field"><span>公共 ECH 入口查询名（可选，留空查目标域名自身的 HTTPS 记录）</span>
        <input className="lb-input" value={echQueryName} disabled={busy}
          placeholder="cloudflare-ech.com"
          onChange={e => setEchQueryName(e.target.value)} />
      </label>}
      {mode === 'ech' && <p className="lb-hint">公共 ECH 入口只替换 DNS 查询名（例如 Cloudflare 前置站点可填 cloudflare-ech.com），真实域名的 SNI 与证书校验不变。留空则查询目标域名自身。</p>}
      {profile && <p className="lb-hint">保存后，所有使用此方案的插件将在后续 HTTP 请求中采用新配置。</p>}
      <div className="lb-row">
        <button className="lb-btn lb-btn-primary" disabled={busy}>保存方案</button>
        <button className="lb-btn lb-btn-ghost" type="button" disabled={busy} onClick={close}>取消</button>
      </div>
    </form>
  </Card>
}

export function NetworkProfilesPanel({ onBack }: { onBack: () => void }) {
  const { data, busy, load, save } = useNetworkProfiles()
  const [editor, setEditor] = useState<Profile | 'new' | null>(null)
  const [deleting, setDeleting] = useState('')
  useEffect(() => { void load() }, [load])
  return <SubPage title="插件 HTTP 网络方案" onBack={onBack}>
    <Card>
      <Scope />
      <p className="lb-hint">在「插件详情 → 设置 → 网络与代理」单独选择方案。未单独选择的插件继承默认方案。</p>
      {data && !editor && <Picker data={data} pluginId={null} />}
    </Card>
    <Card><SurfaceCertificate /></Card>
    {data && (editor ? <Editor profile={editor === 'new' ? undefined : editor} close={() => setEditor(null)} /> : <>
      <button className="lb-btn lb-btn-primary" disabled={busy} onClick={() => setEditor('new')}>新建方案</button>
      <Card><ReleaseSwitches /></Card>
      {data.profiles.map(profile => {
        const plugins = Object.keys(data.bindings).filter(key => data.bindings[key] === profile.id)
        const isDefault = data.defaultId === profile.id
        const used = isDefault || plugins.length > 0
        return <Card key={profile.id}>
          <div className="lb-section-heading">{profile.name}{isDefault && ' · 默认'}</div>
          <p className="lb-hint">{modes[profile.mode]} · 版本 {profile.revision}</p>
          {profile.mode === 'ech' && <p className="lb-hint">沉浸页：通过本地 ECH MITM 代理支持该方案（Windows 需安装本地 CA，Android 无需安装；Cloudflare 验证手动完成）</p>}
          {plugins.length > 0 && <p className="lb-hint">单独绑定：{plugins.join('、')}</p>}
          {used && <p className="lb-hint">删除前请先更换默认方案或解除插件绑定。</p>}
          <div className="lb-row lb-mt-2">
            <button className="lb-btn" disabled={busy} onClick={() => { setDeleting(''); setEditor(profile) }}>编辑</button>
            {deleting === profile.id ? <>
              <button className="lb-btn lb-btn-danger" disabled={busy || used} onClick={() => void save(state => ({
                ...state, profiles: state.profiles.filter(p => p.id !== profile.id),
              }))}>确认删除</button>
              <button className="lb-btn" disabled={busy} onClick={() => setDeleting('')}>取消</button>
            </> : <button className="lb-btn lb-btn-ghost" disabled={busy || used} onClick={() => setDeleting(profile.id)}>删除</button>}
          </div>
        </Card>
      })}
    </>)}
    <Status />
  </SubPage>
}
