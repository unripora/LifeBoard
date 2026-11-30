import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import type { PluginRowDto } from '../bridge/types'
import { PageTitle } from '../components/Card'
import { usePlugins } from '../store/plugins'

/**
 * 插件列表页（M5c-1）。
 *
 * 对齐 Compose 版：安装卡、已装行（登录胶囊 + 开关 + 三点菜单）、
 * 待信任包、无法加载的包、卸载确认与登录弹窗。
 *
 * 「能不能信任」由宿主按包名与签名指纹自己判断，这里只把指纹展示给用户看。
 */
export function PluginsPage() {
  const page = usePlugins((s) => s.page)
  const loading = usePlugins((s) => s.loading)
  const error = usePlugins((s) => s.error)
  const message = usePlugins((s) => s.message)
  const consuming = usePlugins((s) => s.installing)
  const login = usePlugins((s) => s.login)
  const loginValues = usePlugins((s) => s.loginValues)
  const loginBusy = usePlugins((s) => s.loginBusy)
  const confirmUninstall = usePlugins((s) => s.confirmUninstall)
  const conflict = usePlugins((s) => s.conflict)

  const load = usePlugins((s) => s.load)
  const install = usePlugins((s) => s.install)
  const resolveOverwrite = usePlugins((s) => s.resolveOverwrite)
  const trust = usePlugins((s) => s.trust)
  const deletePending = usePlugins((s) => s.deletePending)
  const setEnabled = usePlugins((s) => s.setEnabled)
  const uninstall = usePlugins((s) => s.uninstall)
  const sync = usePlugins((s) => s.sync)
  const startLogin = usePlugins((s) => s.startLogin)
  const updateLoginValue = usePlugins((s) => s.updateLoginValue)
  const submitLogin = usePlugins((s) => s.submitLogin)
  const restartLogin = usePlugins((s) => s.restartLogin)
  const cancelLogin = usePlugins((s) => s.cancelLogin)
  const logout = usePlugins((s) => s.logout)
  const openUninstall = usePlugins((s) => s.openUninstall)
  const closeConfirm = usePlugins((s) => s.closeConfirm)
  const consumeMessage = usePlugins((s) => s.consumeMessage)

  const [openMenu, setOpenMenu] = useState<string | null>(null)

  useEffect(() => {
    void load()
  }, [load])

  // 提示条只停留几秒，避免一直占住顶部
  useEffect(() => {
    if (!message) return
    const timer = window.setTimeout(consumeMessage, 4000)
    return () => window.clearTimeout(timer)
  }, [message, consumeMessage])

  if (loading && !page) return <div className="lb-hint">正在读取插件…</div>
  if (error && !page) return <div className="lb-form-error">加载失败：{error}</div>
  if (!page) return null

  return (
    <div>
      <PageTitle>插件</PageTitle>

      {message && (
        <div className="lb-toast" role="status">
          <span>{message}</span>
          <button className="lb-btn lb-btn-ghost" onClick={consumeMessage}>
            知道了
          </button>
        </div>
      )}

      {page.engineUnavailable ? (
        <div className="lb-hint">
          这台设备跑不了 JS 插件（引擎不可用），只能查看已安装信息。
        </div>
      ) : (
        <div className="lb-install-card">
          <div>
            <strong>安装插件</strong>
            <div className="lb-hint">选择一个 .jsplugin 包，导入后确认签名指纹才会启用。</div>
          </div>
          <button className="lb-btn lb-btn-primary" disabled={consuming} onClick={() => void install()}>
            {consuming ? '正在导入…' : '选择文件'}
          </button>
        </div>
      )}

      {page.installed.length === 0 && page.pending.length === 0 && page.broken.length === 0 && (
        <div className="lb-hint">还没有安装任何插件。</div>
      )}

      <div className="lb-plugin-list">
        {page.installed.map((row) => (
          <InstalledRow
            key={row.pluginId}
            row={row}
            menuOpen={openMenu === row.pluginId}
            onToggleMenu={() =>
              setOpenMenu((current) => (current === row.pluginId ? null : row.pluginId))
            }
            onToggleEnabled={(enabled) => void setEnabled(row, enabled)}
            onLogin={() => void startLogin(row)}
            onLogout={() => void logout(row)}
            onSync={() => void sync(row)}
            onUninstall={() => {
              setOpenMenu(null)
              openUninstall(row)
            }}
          />
        ))}
      </div>

      {page.pending.length > 0 && (
        <>
          <div className="lb-section-title">待确认的包</div>
          {page.pending.map((pending) => (
            <div className="lb-plugin-row lb-plugin-pending" key={pending.archiveName}>
              <div className="lb-plugin-main">
                <strong>{pending.packageName}</strong>
                <div className="lb-hint">
                  v{pending.versionName} · {pending.reason || '等待确认签名'}
                </div>
                <div className="lb-signature">
                  签名：{pending.signatureHashes.join(' ') || '无签名'}
                </div>
              </div>
              <div className="lb-plugin-actions">
                <button
                  className="lb-btn lb-btn-primary"
                  disabled={pending.unsigned}
                  onClick={() => void trust(pending.archiveName)}
                >
                  信任并使用
                </button>
                <button className="lb-btn" onClick={() => void deletePending(pending.archiveName)}>
                  删除
                </button>
              </div>
            </div>
          ))}
        </>
      )}

      {page.broken.length > 0 && (
        <>
          <div className="lb-section-title">无法加载的包</div>
          {page.broken.map((broken) => (
            <div className="lb-plugin-row lb-plugin-pending" key={broken.archiveName}>
              <div className="lb-plugin-main">
                <strong>{broken.packageName || broken.archiveName}</strong>
                <div className="lb-hint">{broken.reason || '包已损坏，无法加载'}</div>
              </div>
              <div className="lb-plugin-actions">
                <button className="lb-btn" onClick={() => void deletePending(broken.archiveName)}>
                  删除
                </button>
              </div>
            </div>
          ))}
        </>
      )}

      {conflict && (
        <div className="lb-modal" role="dialog" aria-modal="true" onClick={() => void resolveOverwrite(false)}>
          <div className="lb-modal-card" onClick={(event) => event.stopPropagation()}>
            <div className="lb-modal-head">
              <strong>覆盖安装</strong>
            </div>
            <div className="lb-hint">
              {conflict.packageName} 已安装 v{conflict.existingVersionName}，这次导入的是 v
              {conflict.versionName}。覆盖会替换现有包与数据。
            </div>
            <div className="lb-modal-actions">
              <button className="lb-btn" onClick={() => void resolveOverwrite(false)}>
                取消
              </button>
              <button className="lb-btn lb-btn-primary" onClick={() => void resolveOverwrite(true)}>
                覆盖安装
              </button>
            </div>
          </div>
        </div>
      )}

      {confirmUninstall && (
        <div className="lb-modal" role="dialog" aria-modal="true" onClick={closeConfirm}>
          <div className="lb-modal-card" onClick={(event) => event.stopPropagation()}>
            <div className="lb-modal-head">
              <strong>卸载 {confirmUninstall.displayName}</strong>
            </div>
            <div className="lb-hint">
              「仅卸载」会保留插件数据与登录凭据，重新安装后可继续使用；
              「卸载并清除数据」会一并删除这些记录。
            </div>
            <div className="lb-modal-actions">
              <button className="lb-btn" onClick={closeConfirm}>
                取消
              </button>
              <button className="lb-btn" onClick={() => void uninstall(confirmUninstall, false)}>
                仅卸载
              </button>
              <button
                className="lb-btn lb-btn-danger"
                onClick={() => void uninstall(confirmUninstall, true)}
              >
                卸载并清除数据
              </button>
            </div>
          </div>
        </div>
      )}

      {login && (
        <div className="lb-modal" role="dialog" aria-modal="true">
          <div className="lb-modal-card">
            <div className="lb-modal-head">
              <strong>{login.displayName} 登录</strong>
              <button className="lb-btn lb-btn-ghost" onClick={cancelLogin}>
                关闭
              </button>
            </div>
            {login.prompt && <div className="lb-hint">{login.prompt}</div>}
            {login.captchaImage && (
              <img className="lb-captcha" src={login.captchaImage} alt="验证码" />
            )}
            {login.fields.map((field) => (
              <label className="lb-field" key={field.name}>
                <span>{field.displayName}</span>
                <input
                  type={field.secret ? 'password' : 'text'}
                  placeholder={field.hint}
                  value={loginValues[field.name] ?? ''}
                  disabled={loginBusy}
                  onChange={(event) => updateLoginValue(field.name, event.target.value)}
                />
              </label>
            ))}
            {login.error && <div className="lb-form-error">{login.error}</div>}
            <div className="lb-modal-actions">
              {login.canRestart && (
                <button className="lb-btn" disabled={loginBusy} onClick={() => void restartLogin()}>
                  重新输入账号
                </button>
              )}
              <button className="lb-btn lb-btn-primary" disabled={loginBusy} onClick={() => void submitLogin()}>
                {loginBusy ? '正在提交…' : '登录'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

/** 一行已装插件：主体进详情，右侧开关与三点菜单不触发跳转 */
function InstalledRow({
  row,
  menuOpen,
  onToggleMenu,
  onToggleEnabled,
  onLogin,
  onLogout,
  onSync,
  onUninstall,
}: {
  row: PluginRowDto
  menuOpen: boolean
  onToggleMenu: () => void
  onToggleEnabled: (enabled: boolean) => void
  onLogin: () => void
  onLogout: () => void
  onSync: () => void
  onUninstall: () => void
}) {
  const loggedIn = row.loginText.startsWith('已登录')
  return (
    <div className={`lb-plugin-row${row.trusted ? '' : ' lb-plugin-row-off'}`}>
      <Link className="lb-plugin-main" to={`/plugins/${row.pluginId}`}>
        <div className="lb-plugin-title">
          <strong>{row.displayName}</strong>
          {row.needsLogin && (
            <span className={`lb-pill${loggedIn ? '' : ' lb-pill-warn'}`}>
              {loggedIn ? row.loginText : row.authStateUnknown ? '登录状态待确认' : '未登录'}
            </span>
          )}
          {!row.trusted && <span className="lb-pill lb-pill-danger">未启用</span>}
        </div>
        <div className="lb-hint">
          v{row.versionName} · {row.metricCount} 项数据
        </div>
        {row.healthy === false && row.healthMessage && (
          <div className="lb-form-error">{row.healthMessage}</div>
        )}
      </Link>

      <div className="lb-plugin-actions">
        <button
          className={`lb-switch${row.trusted ? ' lb-switch-on' : ''}`}
          role="switch"
          aria-checked={row.trusted}
          aria-label={`${row.trusted ? '停用' : '启用'} ${row.displayName}`}
          onClick={() => onToggleEnabled(!row.trusted)}
        >
          <span />
        </button>
        <div className="lb-menu-wrap">
          <button className="lb-btn lb-btn-ghost" aria-label="更多操作" onClick={onToggleMenu}>
            ⋮
          </button>
          {menuOpen && (
            <div className="lb-menu">
              {row.needsLogin && !loggedIn && (
                <button className="lb-menu-item" onClick={onLogin}>
                  登录
                </button>
              )}
              {row.needsLogin && loggedIn && (
                <button className="lb-menu-item" onClick={onLogout}>
                  退出登录
                </button>
              )}
              <button className="lb-menu-item" disabled={!row.trusted} onClick={onSync}>
                同步数据
              </button>
              <button className="lb-menu-item lb-menu-danger" onClick={onUninstall}>
                卸载
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
