package com.lifeboard.app

/**
 * 本次进程实际运行的界面壳（M10）。
 *
 * 通知的 `PendingIntent` 必须指向「真正承载界面的 Activity」，否则点击会
 * 落到另一个壳、extra 丢失。用户改过偏好但还没重启时，**偏好与运行中的壳
 * 会不一致**，所以只能看运行期标记，不能只看偏好。
 *
 * 进程被杀后重建时标记为空：那时系统按偏好重新选择壳，回落到偏好是正确的。
 */
object ActiveShell {

    const val WEB = "web"
    const val COMPOSE = "compose"

    @Volatile
    var kind: String? = null
}
