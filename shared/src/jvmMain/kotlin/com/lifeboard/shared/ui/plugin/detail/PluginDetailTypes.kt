package com.lifeboard.shared.ui.plugin.detail

/**
 * 详情页展示的插件通用信息。
 *
 * 这些字段全部由宿主读出，**不来自插件自己**：插件在 UI 上说什么都可以，
 * 唯独「装的是哪个包、签名是什么、有没有被信任」必须由宿主说了算，
 * 否则详情页就成了插件自我认证的窗口。
 *
 * @property healthy null 表示还没采集过，不是「正常」也不是「异常」
 * @property healthMessage 仅在异常时有意义
 */
data class PluginDetailInfo(
    val pluginId: String,
    val displayName: String,
    val packageName: String,
    val versionName: String,
    val metricCount: Int,
    val trusted: Boolean,
    val healthy: Boolean?,
    val healthMessage: String,
    val signatureHashes: List<String>,
    val needsLogin: Boolean,
    val loginText: String,
    val needsLoginAction: Boolean,
    /** 这次没问出登录态，界面应显示「登录状态待确认」而不是「未登录」 */
    val authStateUnknown: Boolean = false,
)
