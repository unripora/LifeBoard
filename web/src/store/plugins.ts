import { create } from 'zustand'
import { bridge } from '../bridge'
import type {
  ActionResultDto,
  LoginUiDto,
  PluginInstallResultDto,
  PluginPageDto,
  PluginRowDto,
} from '../bridge/types'
import { usePluginWeb } from './pluginWeb'

/**
 * 插件列表页状态（M5c-1）。
 *
 * 写操作统一「先调桥、再整页重拉」：盘面的健康度与登录态只能由宿主给出，
 * 前端不猜；局部翻转只用于开关这类需要即时反馈的控件（失败时由重拉纠正）。
 */
interface PluginsStore {
  page: PluginPageDto | null
  loading: boolean
  error: string | null
  /** 一次性提示，展示后由页面调 consumeMessage */
  message: string | null
  /** 覆盖安装冲突，非空时弹确认框 */
  conflict: PluginInstallResultDto | null
  /** 导入进行中：连续点击会并发解压到同一个插件目录 */
  installing: boolean
  /** 待确认的卸载；uninstall 需要用户选择是否清数据 */
  confirmUninstall: PluginRowDto | null
  /** 待确认的「停止使用 / 清除数据」 */
  confirmDanger: { kind: 'revoke' | 'clearData'; row: PluginRowDto } | null
  /** 登录表单；state=NEED_INPUT 时有值 */
  login: LoginUiDto | null
  loginValues: Record<string, string>
  loginBusy: boolean

  load: () => Promise<void>
  install: () => Promise<void>
  resolveOverwrite: (confirm: boolean) => Promise<void>
  trust: (archiveName: string) => Promise<void>
  deletePending: (archiveName: string) => Promise<void>
  setEnabled: (row: PluginRowDto, enabled: boolean) => Promise<void>
  uninstall: (row: PluginRowDto, clearData: boolean) => Promise<void>
  sync: (row: PluginRowDto, instanceId?: string) => Promise<void>
  startLogin: (row: PluginRowDto, instanceId?: string) => Promise<void>
  updateLoginValue: (name: string, value: string) => void
  submitLogin: () => Promise<void>
  restartLogin: () => Promise<void>
  cancelLogin: () => void
  logout: (row: PluginRowDto, instanceId?: string) => Promise<void>
  openUninstall: (row: PluginRowDto) => void
  openDanger: (kind: 'revoke' | 'clearData', row: PluginRowDto) => void
  closeConfirm: () => void
  consumeMessage: () => void
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))

export const usePlugins = create<PluginsStore>((set, get) => {
  let refreshPollTimer: ReturnType<typeof setTimeout> | null = null
  let refreshPollAttempts = 0

  /** 后台刷新健康度/登录态期间短暂轮询，避免首屏等待插件调用 */
  function scheduleRefreshPoll(page: PluginPageDto) {
    if (!page.refreshing || page.refreshing.length === 0) {
      refreshPollAttempts = 0
      return
    }
    if (refreshPollAttempts >= 20) {
      refreshPollAttempts = 0
      return
    }
    refreshPollAttempts += 1
    if (refreshPollTimer) clearTimeout(refreshPollTimer)
    refreshPollTimer = setTimeout(() => {
      void pollPage()
    }, 500)
  }

  async function pollPage() {
    try {
      const page = await bridge.call('plugin.page', undefined)
      set({ page })
      scheduleRefreshPoll(page)
    } catch {
      refreshPollAttempts = 0
    }
  }

  /** 写操作后整页重拉，并把一句结果放进提示条 */
  async function reload(message?: string) {
    try {
      const page = await bridge.call('plugin.page', undefined)
      set({ page, loading: false, error: null, ...(message ? { message } : {}) })
      scheduleRefreshPoll(page)
    } catch (error) {
      set({ loading: false, error: errorText(error), ...(message ? { message } : {}) })
    }
  }

  /** 登录接口的统一出口：按 state 决定「留表单 / 关表单 / 只提示」 */
  async function applyLogin(ui: LoginUiDto) {
    if (ui.state === 'NEED_INPUT') {
      const current = get().loginValues
      const kept: Record<string, string> = {}
      for (const field of ui.fields) {
        if (current[field.name] !== undefined) kept[field.name] = current[field.name]
      }
      set({ login: ui, loginValues: kept, loginBusy: false })
      return
    }
    if (ui.state === 'FAILED') {
      const open = get().login
      if (open) {
        set({ login: { ...open, error: ui.error }, loginBusy: false })
      } else {
        set({ login: null, loginBusy: false, message: ui.message ?? ui.error })
      }
      return
    }
    // SUCCESS / CLOSED
    set({ login: null, loginValues: {}, loginBusy: false, message: ui.message })
    // 登录成功后插件会给出账号名：回填到当前实例名，用户可以再手动改；
    // 回填失败不影响登录结果，只是实例名保持占位
    if (ui.state === 'SUCCESS' && ui.instanceId && ui.accountName) {
      try {
        await bridge.call('plugin.instance.rename', {
          pluginId: ui.pluginId,
          instanceId: ui.instanceId,
          label: ui.accountName,
        })
      } catch {
        // 忽略：账号名回填是锦上添花
      }
    }
    await reload()
  }

  async function callAuth(
    pluginId: string,
    instanceId: string,
    intent: string,
    values?: Record<string, string>,
  ) {
    set({ loginBusy: true })
    try {
      const ui = await bridge.call('plugin.auth', { pluginId, instanceId, intent, values })
      await applyLogin(ui)
    } catch (error) {
      set({ loginBusy: false, message: `登录失败：${errorText(error)}` })
    }
  }

  return {
    page: null,
    loading: true,
    error: null,
    message: null,
    conflict: null,
    installing: false,
    confirmUninstall: null,
    confirmDanger: null,
    login: null,
    loginValues: {},
    loginBusy: false,

    async load() {
      refreshPollAttempts = 0
      set({ loading: true })
      await reload()
    },

    async install() {
      if (get().installing) return
      set({ installing: true })
      try {
        const result = await bridge.call('plugin.install', undefined)
        if (result.kind === 'CANCELLED') {
          set({ installing: false })
          return
        }
        if (result.kind === 'CONFLICT') {
          set({ conflict: result, installing: false })
          return
        }
        // 安装结果只带包名、不保证等于 pluginId：整体失效网页入口缓存，代价只是重问一次
        usePluginWeb.getState().invalidate()
        await reload(result.message ?? undefined)
        set({ installing: false })
      } catch (error) {
        set({ installing: false, message: `导入失败：${errorText(error)}` })
      }
    },

    async resolveOverwrite(confirm) {
      try {
        await bridge.call('plugin.overwrite', { confirm })
        if (confirm) usePluginWeb.getState().invalidate()
        set({
          conflict: null,
          message: confirm ? '已覆盖安装，确认指纹后才会启用' : '已取消覆盖安装',
        })
        await reload()
      } catch (error) {
        set({ conflict: null, message: `覆盖安装失败：${errorText(error)}` })
      }
    },

    async trust(archiveName) {
      try {
        const ok = await bridge.call('plugin.trust', { archiveName })
        if (ok) usePluginWeb.getState().invalidate()
        await reload(ok ? '已信任，插件开始加载' : '信任失败，请刷新后重试')
      } catch (error) {
        set({ message: `信任失败：${errorText(error)}` })
      }
    },

    async deletePending(archiveName) {
      try {
        await bridge.call('plugin.deletePending', { archiveName })
        await reload(`已删除 ${archiveName}`)
      } catch (error) {
        set({ message: `删除失败：${errorText(error)}` })
      }
    },

    async setEnabled(row, enabled) {
      // 开关先本地翻转，避免等重拉才动；失败时重拉会把它纠正回来
      set((state) => ({
        page: state.page
          ? {
              ...state.page,
              installed: state.page.installed.map((item) =>
                item.pluginId === row.pluginId ? { ...item, trusted: enabled } : item,
              ),
            }
          : state.page,
      }))
      try {
        const ok = await bridge.call('plugin.enabled', { pluginId: row.pluginId, enabled })
        if (ok) usePluginWeb.getState().invalidate(row.pluginId)
        await reload(
          ok
            ? enabled
              ? `已启用 ${row.displayName}`
              : `已停止使用 ${row.displayName}`
            : `${enabled ? '启用' : '停止'} ${row.displayName} 失败：插件可能正在执行后台任务，请等任务结束后重试`,
        )
      } catch (error) {
        set({ message: `${enabled ? '启用' : '停止'}失败：${errorText(error)}` })
        await reload()
      }
    },

    async uninstall(row, clearData) {
      try {
        const ok = await bridge.call('plugin.uninstall', {
          pluginId: row.pluginId,
          clearData,
        })
        set({ confirmUninstall: null })
        if (!ok) {
          // 宿主拒绝的唯一常见原因是后台任务仍在跑，此时抽走包会中断任务
          await reload(`卸载 ${row.displayName} 失败：插件可能正在执行后台任务，请等任务结束后重试`)
          return
        }
        usePluginWeb.getState().invalidate(row.pluginId)
        await reload(
          clearData
            ? `已卸载 ${row.displayName} 并清除数据`
            : `已卸载 ${row.displayName}，数据已保留`,
        )
      } catch (error) {
        set({ confirmUninstall: null, message: `卸载失败：${errorText(error)}` })
      }
    },

    async sync(row, instanceId = '') {
      try {
        const result: ActionResultDto = await bridge.call('plugin.sync', {
          pluginId: row.pluginId,
          instanceId,
        })
        await reload(result.message ?? (result.ok ? '同步完成' : '同步失败'))
      } catch (error) {
        set({ message: `同步失败：${errorText(error)}` })
      }
    },

    async startLogin(row, instanceId = '') {
      await callAuth(row.pluginId, instanceId, 'OPEN')
    },

    updateLoginValue(name, value) {
      set((state) => ({ loginValues: { ...state.loginValues, [name]: value } }))
    },

    async submitLogin() {
      const login = get().login
      if (!login) return
      await callAuth(login.pluginId, login.instanceId, 'SUBMIT', get().loginValues)
    },

    async restartLogin() {
      const login = get().login
      if (!login) return
      await callAuth(login.pluginId, login.instanceId, 'RESTART')
    },

    cancelLogin() {
      // 只收起表单，不清插件的中间态：用户可能只是暂时关掉
      set({ login: null, loginBusy: false })
    },

    async logout(row, instanceId = '') {
      await callAuth(row.pluginId, instanceId, 'LOGOUT')
    },

    openUninstall(row) {
      set({ confirmUninstall: row })
    },

    openDanger(kind, row) {
      set({ confirmDanger: { kind, row } })
    },

    closeConfirm() {
      set({ confirmUninstall: null, confirmDanger: null })
    },

    consumeMessage() {
      set({ message: null })
    },
  }
})
