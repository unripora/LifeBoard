package com.lifeboard.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ViewportProbePolicyTest {
    @Test
    fun modalWindowHidesBothPanelAndRecallHandle() {
        val state = WindowFocusYieldState()
        assertEquals(
            ProbeVisibility(panelVisible = false, recallVisible = false),
            state.onFocusLost(ProbeVisibility(panelVisible = true, recallVisible = false)),
        )
    }

    @Test
    fun closingModalRestoresUnpinnedPanel() {
        val state = WindowFocusYieldState()
        state.onFocusLost(ProbeVisibility(panelVisible = true, recallVisible = false))

        assertEquals(
            ProbeVisibility(panelVisible = true, recallVisible = false),
            state.onFocusGained(pinned = false),
        )
        assertNull(state.onFocusGained(pinned = false))
    }

    @Test
    fun closingModalKeepsPinnedPanelHiddenAndOffersRecall() {
        val state = WindowFocusYieldState()
        state.onFocusLost(ProbeVisibility(panelVisible = true, recallVisible = false))

        assertEquals(
            ProbeVisibility(panelVisible = false, recallVisible = true),
            state.onFocusGained(pinned = true),
        )
    }

    @Test
    fun hiddenStateStaysHiddenAcrossModalFocusChange() {
        val state = WindowFocusYieldState()
        assertNull(state.onFocusLost(ProbeVisibility(panelVisible = false, recallVisible = false)))
        assertNull(state.onFocusGained(pinned = false))
    }

    @Test
    fun postDragHoverWaitsForMovementAwayFromReleasePoint() {
        val gate = PostDragHoverGate(minimumMovementPx = 2f)
        gate.onMouseReleased(100f, 200f)

        assertTrue(gate.shouldIgnoreHover(100f, 200f))
        assertTrue(gate.shouldIgnoreHover(101f, 200f))
        assertFalse(gate.shouldIgnoreHover(103f, 200f))
        assertFalse(gate.shouldIgnoreHover(100f, 200f))
    }

    @Test
    fun hoverGateDoesNotBlockBeforeMouseRelease() {
        val gate = PostDragHoverGate()
        assertFalse(gate.shouldIgnoreHover(100f, 200f))
    }
}
