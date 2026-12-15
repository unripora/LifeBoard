package com.lifeboard.app

import com.lifeboard.app.platform.AppProcess
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class AppProcessTest {
    @Test
    fun onlyPackageProcessIsMain() {
        assertTrue(AppProcess.isMainProcess("com.lifeboard.app", "com.lifeboard.app"))
        assertFalse(AppProcess.isMainProcess("com.lifeboard.app:surface", "com.lifeboard.app"))
        assertFalse(AppProcess.isMainProcess(null, "com.lifeboard.app"))
        assertFalse(AppProcess.isMainProcess("", "com.lifeboard.app"))
    }
}
