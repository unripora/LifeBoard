package com.lifeboard.shared.dashboard

/** 页签名最大长度。中英文都按字符数算，不区分宽窄 */
const val MAX_TAB_NAME_LENGTH = 20

/**
 * 校验并归一化页签名，不合法返回 null。
 *
 * 新建、改名与 Web 端共用这一份，避免多条路径的规则慢慢分叉。
 * 长度不在这里截断——截断会让用户敲的字无声消失，
 * 界面应该按 [MAX_TAB_NAME_LENGTH] 禁用按钮并说明原因。
 */
fun validateTabName(raw: String): String? =
    raw.trim().takeIf { it.isNotEmpty() && it.length <= MAX_TAB_NAME_LENGTH }
