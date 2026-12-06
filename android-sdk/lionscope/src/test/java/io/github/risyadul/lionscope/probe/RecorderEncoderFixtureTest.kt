package io.github.risyadul.lionscope.probe

import io.github.risyadul.lionscope.DEVICE_PROTOCOL_V16
import io.github.risyadul.lionscope.FakeLink
import io.github.risyadul.lionscope.ScreenKind
import io.github.risyadul.lionscope.ScreenRef
import io.github.risyadul.lionscope.SpanKind
import org.junit.Assert.assertEquals
import org.junit.Test
import java.io.File

/**
 * Reproduces `protocol/fixtures/recorder-messages.ndjson` byte-for-byte from a real [TimelineRecorder] for both:
 * - resolved method labels (via [MethodLabelResolver]), plus semantic spans, startup replay, and parent linking;
 * - unresolved method ids (no resolver: `"#<signed-int>"`, `row.lib = "unknown"`, `span.lib` omitted).
 */
class RecorderEncoderFixtureTest {

    @Test
    fun reproducesResolvedAndUnresolvedRecorderFixtureByteForByte() {
        var mono = 1_042_100_000_000L
        var wall = 1_792_516_397_100L
        var onMain = true
        var bgTid = 4120

        val recorder = TimelineRecorder(
            nanoTime = { mono },
            wallClock = { wall },
            apiLevel = 36,
            readBuildInfoMainProcess = { "com.example.shop" },
            readApi28ProcessName = { "com.example.shop" },
            startupWindowMs = 30_000L,
            tableBits = 6,
            ringCapacity = 32,
            calibrator = { CalibrationResult(coarseNsPerCall = 4.6, nanoNsPerCall = 4.6) },
            runSenderThread = false,
            isMainThread = { onMain },
            currentTid = { bgTid },
        )
        recorder.labelResolver = MethodLabelResolver { id ->
            when (id) {
                1001 -> ResolvedMethod("com.example.shop.CatalogVm.load()V", "com.example.shop")
                1002 -> ResolvedMethod("com.example.shop.CatalogVm.parse()V", "com.example.shop")
                else -> null
            }
        }
        recorder.bootstrap()

        val catalog = ScreenRef("catalog", "com.example.shop.ui.catalog.CatalogFragment", ScreenKind.FRAGMENT)
        val cart = ScreenRef("cart", "com.example.shop.ui.cart.CartFragment", ScreenKind.FRAGMENT)

        // Startup visit 1 (resolved labels):
        recorder.onScreenTransition(ts = 1_792_516_397_100L, screen = catalog, visit = 1, monoNs = 1_042_100_000_000L)
        recorder.semanticSpans.recordSpan(
            kind = SpanKind.API,
            name = "GET /catalog",
            startNs = 1_042_110_000_000L,
            durNs = 18_000_000L,
            lib = "com.squareup.okhttp3:okhttp",
            visit = 1,
            sectioned = true,
            async = true,
            httpRef = 15,
            tid = 4120,
        )
        // Nested method probes on main thread: inner parse() exits before outer load().
        recorder.methodTable()!!.record(1002, 500_000L) // below span threshold
        recorder.methodTable()!!.record(1002, 4_000_000L)
        recorder.spanRing()!!.recordMethodSpan(1002, 1_042_122_000_000L, 4_000_000L)
        recorder.methodTable()!!.record(1001, 12_000_000L)
        recorder.spanRing()!!.recordMethodSpan(1001, 1_042_120_000_000L, 12_000_000L)

        // Transition to visit 2 during startup window.
        recorder.onScreenTransition(ts = 1_792_516_397_300L, screen = cart, visit = 2, monoNs = 1_042_300_000_000L)
        recorder.pumpOnce()

        // Verified v16 profiling session connects at anchor (1042500000000, 1792516397500).
        mono = 1_042_500_000_000L
        wall = 1_792_516_397_500L
        val link = FakeLink()
        recorder.attach(link)
        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        recorder.pumpOnce()

        // Live visit 2 without a label resolver (unresolved ids: positive 4242 and negative -9001).
        recorder.labelResolver = null
        recorder.methodTable()!!.record(4242, 1_000_000L) // below span threshold
        recorder.methodTable()!!.record(4242, 6_000_000L)
        recorder.spanRing()!!.recordMethodSpan(4242, 1_042_310_000_000L, 6_000_000L)

        onMain = false
        bgTid = 4125
        recorder.methodTable()!!.record(-9001, 18_000_000L)
        recorder.spanRing()!!.recordMethodSpan(-9001, 1_042_320_000_000L, 18_000_000L)

        // End visit 2 (background) and flush live spans + visit 2 methodStats at anchor (1042600000000, 1792516397600).
        mono = 1_042_600_000_000L
        wall = 1_792_516_397_600L
        recorder.onScreenTransition(ts = wall, screen = null, visit = null, monoNs = mono)
        recorder.pumpOnce()

        val actual = link.v16Lines.joinToString("") { "$it\n" }
        val dir = System.getProperty("lionscope.fixtures") ?: "../../protocol/fixtures"
        assertEquals(File(dir, "recorder-messages.ndjson").readText(Charsets.UTF_8), actual)
    }
}
