package com.lifeboard.shared.platform

import kotlinx.serialization.Serializable

/**
 * 系统级能力的自检与引导（M9）。
 *
 * ## 为什么单独抽一个接口
 *
 * 通知权限、通知使用权、精确闹钟、无障碍读屏、LSPosed 模块状态——这五项
 * 都只有 Android 有。设置页是共享的，若把判断写进界面，桌面端就会出现
 * 一堆「能点但没意义」的按钮。做法与 [CaptureBackend] 一致：
 * 平台自报 [available]，为 false 时整块不画。
 *
 * ## 为什么返回已拼好的条目而不是布尔
 *
 * 对齐 `SourceHealthProbe` 的理由：每个能力都要能说清「叫什么、为什么缺、
 * 怎么去开」，只给布尔会让界面层重新拼一遍平台知识。
 */
interface NativeStatusBackend {

    /** 这一端是否有这些系统能力。桌面端返回 false，设置页整块显示说明 */
    val available: Boolean

    /**
     * 逐项自检。
     *
     * 顺序按「缺了会彻底失效」到「缺了只是体验差」排列，与
     * `RemindPermissions.checkAll` 的既有口径一致。
     */
    fun items(): List<NativeStatusItem>

    /**
     * 跳到某项对应的系统设置页。
     *
     * @return false 表示这个键不认识或不支持跳转（例如 LSPosed 状态没有系统页面）
     */
    fun openSettings(key: String): Boolean

    companion object {
        /** 没有系统权限概念的宿主（桌面/纯测试）用它，`available=false` */
        val Unavailable: NativeStatusBackend = object : NativeStatusBackend {
            override val available: Boolean = false
            override fun items(): List<NativeStatusItem> = emptyList()
            override fun openSettings(key: String): Boolean = false
        }
    }
}

/** 一项系统能力的自检结果 */
@Serializable
data class NativeStatusItem(
    /** 稳定键，用于 `app.native.open`；与 `RemindPermissions.KEY_*` 对齐 */
    val key: String,
    val title: String,
    val description: String,
    val granted: Boolean,
    /** 缺了会彻底失效的项在界面上优先展示、并强调「去开启」 */
    val required: Boolean,
    /** 附加说明（如 LSPosed 最近一次上报时间）；没有则为 null */
    val detail: String? = null,
)

/** `app.native.status` 的返回结构 */
@Serializable
data class NativeStatusDto(
    /** 平台是否具备这些能力；false 时 items 恒为空 */
    val available: Boolean,
    val items: List<NativeStatusItem>,
)
