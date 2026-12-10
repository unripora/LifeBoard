import { useEffect } from 'react'
import { Card } from '../Card'
import { useSettingsExtras } from '../../store/settings'
import { HintTip } from './HintTip'
import { SubPage } from './SubPage'

/**
 * 设置子页「数据采集」（M5d）。
 *
 * 与 Compose 的降级口径一致：平台不支持自动刷新时整块换成说明文字，
 * 不画一组「选了也没用」的按钮；没有读屏能力时不画灭屏开关，而不是灰掉。
 */
export function CollectionPanel({ onBack }: { onBack: () => void }) {
  const {
    interval,
    supportsAutoRefresh,
    options,
    captureAvailable,
    pauseOnScreenOff,
    loading,
    message,
    load,
    setInterval,
    setPauseOnScreenOff,
    dismissMessage,
  } = useSettingsExtras()

  useEffect(() => {
    void load()
  }, [load])

  return (
    <SubPage title="数据采集" onBack={onBack}>
      <Card>
        <div className="lb-settings-block-head">
          <div className="lb-section-heading">数据源自动刷新</div>
          <HintTip
            text={
              supportsAutoRefresh
                ? '统一刷新内置数据源、自建源与已安装的插件，没有单独给某个插件配周期的入口。系统会为省电合并后台任务，实际时间可能晚于设定；关闭后仍可在插件详情页手动同步。'
                : '当前平台不支持后台自动刷新：应用关闭后不会在后台采集。打开应用时会自动补齐最近一次数据，也可以在插件详情页手动同步。'
            }
          />
        </div>
        {supportsAutoRefresh && (
          <div className="lb-settings-options">
            {options.map((option) => (
              <button
                key={option.name}
                className={
                  'lb-settings-option' +
                  (interval === option.name ? ' lb-settings-option-active' : '')
                }
                onClick={() => void setInterval(option.name)}
              >
                <span>{option.label}</span>
                {interval === option.name && <span className="lb-settings-check">✓</span>}
              </button>
            ))}
          </div>
        )}
      </Card>

      {captureAvailable && (
        <Card>
          <div className="lb-settings-block-head">
            <div className="lb-section-heading">灭屏时暂停采集</div>
            <HintTip text="灭屏后界面不再对用户可见，继续读屏只耗电不产出。如果你在投屏、息屏显示等场景下灭屏后仍需要抓取，可以关闭。" />
          </div>
          <div className="lb-settings-switchrow">
            <span>灭屏时暂停读屏</span>
            <button
              className={'lb-switch' + (pauseOnScreenOff ? ' lb-switch-on' : '')}
              onClick={() => void setPauseOnScreenOff(!pauseOnScreenOff)}
              aria-label="灭屏时暂停读屏"
            >
              <span />
            </button>
          </div>
        </Card>
      )}

      {loading && <p className="lb-hint">正在读取采集设置…</p>}

      {message && (
        <div className="lb-toast">
          <span>{message}</span>
          <button className="lb-btn lb-btn-ghost lb-btn-mini" onClick={dismissMessage}>
            知道了
          </button>
        </div>
      )}
    </SubPage>
  )
}
