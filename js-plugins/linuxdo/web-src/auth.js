/**
 * 认证状态（2.1）：未登录 / 校验中 / 已登录 / 失效。
 *
 * 本插件不保存任何凭据：登录会话由宿主 Cookie jar 持有（用户在沉浸页手动登录，
 * 或后续接入系统浏览器授权），这里只负责「探测当前是谁」并把结果分四态给 UI。
 *
 * 探测方式：请求 `/session/current.json`。返回带 username 即已登录；
 * 403 / 未登录提示即未登录；网络或风控拦截则单列为失效，提示用户去过盾/重登。
 */
import { fetchJson, ApiError, resetCsrf } from './api.js'

export const AuthState = {
    UNKNOWN: 'unknown',
    CHECKING: 'checking',
    SIGNED_IN: 'signed_in',
    SIGNED_OUT: 'signed_out',
    BROKEN: 'broken',
}

const listeners = new Set()

const session = {
    state: AuthState.UNKNOWN,
    username: '',
    // 失效原因，仅 BROKEN 时有值
    reason: '',
}

export function current() {
    return session
}

/** 订阅状态变化，返回取消订阅函数 */
export function subscribe(listener) {
    listeners.add(listener)
    return () => listeners.delete(listener)
}

function setState(next, username, reason) {
    session.state = next
    session.username = username || ''
    session.reason = reason || ''
    if (next !== AuthState.SIGNED_IN) resetCsrf()
    for (const listener of Array.from(listeners)) {
        try {
            listener(session)
        } catch {
            // 订阅方的异常不能影响其它订阅者
        }
    }
}

/**
 * 探测登录态。成功解析出用户名即已登录；未登录是正常结果，不算错误。
 */
export async function refresh() {
    setState(AuthState.CHECKING)
    try {
        const data = await fetchJson('/session/current.json')
        const user = (data && data.current_user) || null
        const username = user && String(user.username || '')
        if (!username) {
            setState(AuthState.SIGNED_OUT)
            return session
        }
        setState(AuthState.SIGNED_IN, username)
    } catch (error) {
        if (error instanceof ApiError && (error.kind === 'session' || error.kind === 'forbidden')) {
            setState(AuthState.SIGNED_OUT)
        } else {
            setState(AuthState.BROKEN, '', error instanceof Error ? error.message : String(error))
        }
    }
    return session
}

/** 写操作失败且判定为登录态问题：就地标记失效，等 UI 引导用户重登 */
export function markBroken(reason) {
    if (session.state === AuthState.BROKEN) return
    setState(AuthState.BROKEN, session.username, reason || '登录状态已失效')
}

/** 外层重新授权/手动登录后调用，清掉失效标记并重新探测 */
export async function recheck() {
    return refresh()
}

/** 需要登录才能做的动作先过这一关，未登录直接抛可读错误 */
export function requireSignedIn() {
    if (session.state === AuthState.SIGNED_IN) return session.username
    if (session.state === AuthState.BROKEN) {
        throw new Error('登录状态已失效，请重新登录后再试')
    }
    throw new Error('该操作需要登录，请先在沉浸页登录后重试')
}
