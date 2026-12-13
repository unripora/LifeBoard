package com.lifeboard.app.web

import com.lifeboard.shared.plugin.web.SharedPluginWebBackend

/**
 * 站点容器读取皮肤资源用的后端句柄。
 *
 * 皮肤源码在插件包里（`surface/`），只能由 [SharedPluginWebBackend] 读；
 * 它原本是 WebShellActivity 的私有字段，而容器是另一个 Activity。
 * 这里放一份进程级只读引用：由 WebShellActivity 创建时挂上、销毁时清空，
 * 容器只调用其只读的 `surfaceSkin`，不参与网页/代理等其它能力。
 */
object SurfaceSkinRuntime {
    @Volatile
    var backend: SharedPluginWebBackend? = null
}
