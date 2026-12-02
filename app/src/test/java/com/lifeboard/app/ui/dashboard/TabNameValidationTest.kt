package com.lifeboard.app.ui.dashboard

import com.lifeboard.shared.dashboard.MAX_TAB_NAME_LENGTH
import com.lifeboard.shared.dashboard.validateTabName
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/**
 * 页签名归一化（M6b1）。
 *
 * `validateTabName` 同时给「新建」和「改名」用，这两条路径的规则必须一模一样，
 * 否则会出现「新建时不让叫的名字，改个名就能叫」。
 *
 * 这里测真实实现，不再在 androidTest 里复制一份同规则的副本来互锁——
 * 副本只能证明两份代码一致，证明不了生产代码是对的。
 *
 * 依赖 Compose 仪表盘模型（`DashboardUiState` / `DashboardDefaults`）的布局判定
 * 随那套 UI 一起删除，不再保留；纯校验逻辑仍在使用，继续覆盖。
 */
class TabNameValidationTest {

    @Test
    fun blankNamesAreRejected() {
        listOf("", " ", "   ", "\t", "\n", " \t\n ").forEach { raw ->
            assertNull("空白名字应判非法：${raw.replace("\n", "\\n")}", validateTabName(raw))
        }
    }

    @Test
    fun surroundingWhitespaceIsTrimmed() {
        assertEquals("待办", validateTabName("  待办  "))
        assertEquals("todo", validateTabName("\ttodo\n"))
    }

    @Test
    fun lengthLimitIsInclusive() {
        val max = MAX_TAB_NAME_LENGTH
        assertEquals("正好 $max 个字符合法", "a".repeat(max), validateTabName("a".repeat(max)))
        assertNull("$max+1 个字符必须被拒", validateTabName("a".repeat(max + 1)))
    }

    @Test
    fun chineseCountsByCharacterNotByte() {
        // 「汉」的 UTF-8 编码是 3 字节，若按字节算，7 个字就超 20 了。
        // 用户看到的是字数，所以只能按字符数限
        val max = MAX_TAB_NAME_LENGTH
        assertEquals("汉".repeat(max), validateTabName("汉".repeat(max)))
        assertNull(validateTabName("汉".repeat(max + 1)))
    }

    @Test
    fun trimHappensBeforeLengthCheck() {
        // 首尾空白不该把名字顶出上限：去掉空白后正好合规，就该放行
        val max = MAX_TAB_NAME_LENGTH
        assertEquals("a".repeat(max), validateTabName("  ${"a".repeat(max)}  "))
    }

    @Test
    fun innerSpacesArePreserved() {
        // 只去首尾，中间的空白是用户起名的一部分
        assertEquals("我的 页签", validateTabName(" 我的 页签 "))
    }
}
