package io.github.risyadul.lionscope.hooks

import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

/** Verifies [NavHooks.created] failure containment via its package-private dispatch seam (ADR 0005, issue #81). */
class NavHooksContainmentTest {

    @After
    fun tearDown() {
        NavHooks.setDispatchForTesting(null)
    }

    @Test
    fun hookBodyContainsNonFatalFailuresAndRethrowsVirtualMachineError() {
        var calls = 0
        NavHooks.setDispatchForTesting {
            calls++
            throw IllegalStateException("simulated nav hook boom")
        }

        // Null is ignored before dispatch.
        NavHooks.created(null)
        assertEquals(0, calls)

        // Non-fatal Throwable is contained and never escapes NavHooks.created.
        NavHooks.created(Any())
        NavHooks.created(Any())
        assertEquals(2, calls)

        // Non-VirtualMachineError Error (e.g. AssertionError / LinkageError) is also contained.
        NavHooks.setDispatchForTesting {
            throw LinkageError("simulated linkage mismatch")
        }
        NavHooks.created(Any())

        // VirtualMachineError MUST propagate (ADR 0005).
        NavHooks.setDispatchForTesting {
            throw OutOfMemoryError("simulated oom")
        }
        assertThrows(OutOfMemoryError::class.java) {
            NavHooks.created(Any())
        }
    }
}
