import { usePlugins } from '../store/plugins'

/**
 * 插件登录表单弹窗。
 *
 * 插件页与插件详情页共用同一份登录状态（`usePlugins`），所以抽成组件：
 * 两处各自渲染即可，谁触发 `startLogin` 谁就会看到这个表单。
 * 表单不区分账号实例——实例 id 已随 `LoginUiDto` 一起进来，提交时原样带回。
 */
export function PluginLoginDialog() {
  const login = usePlugins((s) => s.login)
  const loginValues = usePlugins((s) => s.loginValues)
  const loginBusy = usePlugins((s) => s.loginBusy)
  const updateLoginValue = usePlugins((s) => s.updateLoginValue)
  const submitLogin = usePlugins((s) => s.submitLogin)
  const restartLogin = usePlugins((s) => s.restartLogin)
  const cancelLogin = usePlugins((s) => s.cancelLogin)

  if (!login) return null

  return (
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
          <button
            className="lb-btn lb-btn-primary"
            disabled={loginBusy}
            onClick={() => void submitLogin()}
          >
            {loginBusy ? '正在提交…' : '登录'}
          </button>
        </div>
      </div>
    </div>
  )
}
