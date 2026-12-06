package io.github.risyadul.lionscope

import androidx.compose.runtime.Composer
import androidx.compose.runtime.CompositionTracer
import androidx.compose.runtime.InternalComposeTracingApi
import androidx.compose.runtime.isTraceInProgress
import androidx.compose.runtime.traceEventEnd
import androidx.compose.runtime.traceEventStart
import io.github.risyadul.lionscope.probe.CalibrationResult
import io.github.risyadul.lionscope.probe.TimelineRecorder
import io.github.risyadul.lionscope.probe.TraceBridge
import org.junit.After
import org.junit.Test

/**
 * Repeatable JVM timing benchmark for [LionscopeCompositionTracer] (ADR 0005 / #85 finding 1).
 *
 * Reports per-event nanoseconds (warmup + median of 5 rounds) to stdout without asserting wall-clock thresholds so CI
 * remains deterministic across noisy runners.
 */
@OptIn(InternalComposeTracingApi::class)
class ComposeTracerBenchmarkTest {

    @After
    fun resetComposerTracer() {
        ComposeTracerSupport.resetForTesting()
        Composer.setTracer(NOOP_TRACER)
    }

    @Test
    fun reportComposeTracerHotPathTiming() {
        var fakeMono = 1_000_000_000L
        val recorder = TimelineRecorder(
            nanoTime = { fakeMono },
            wallClock = { 1_792_516_400_000L },
            apiLevel = 36,
            readBuildInfoMainProcess = { "com.example.shop" },
            readApi28ProcessName = { "com.example.shop" },
            tableBits = 6,
            ringCapacity = 8_192,
            calibrator = { CalibrationResult(4.5, 25.0) },
            traceBridge = DisabledTraceBridge,
            runSenderThread = false,
            isMainThread = { true },
        )
        recorder.confirmMainProcess()
        val link = FakeLink()
        recorder.attach(link)
        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        recorder.pumpOnce()
        link.v16Lines.clear()

        ComposeTracerInstaller.install(
            appPackage = "com.example.shop",
            recorder = recorder,
            libraryForClass = { if (it.startsWith("androidx.compose.material3.")) "androidx.compose.material3:material3-android" else null },
            isLibraryLookupAvailable = { true },
        )

        val infos = arrayOf(
            "com.example.shop.CatalogScreen (Shop.kt:45)",
            "com.example.shop.ProductCard (Shop.kt:75)",
            "androidx.compose.material3.Button (Button.kt:121)",
            "com.example.shop.ToastHost (Shop.kt:70)",
        )

        // 1. Sub-threshold composable pair (recording ON, dur = 50 us < 1 ms threshold) — the 70-85% common case.
        val subEvents = 100_000
        fun runSubThreshold(count: Int) {
            var idx = 0
            while (idx < count) {
                val info = infos[idx and 3]
                if (isTraceInProgress()) {
                    traceEventStart(idx and 3, 0, -1, info)
                }
                fakeMono += 50_000L // 0.05 ms (< 1 ms)
                if (isTraceInProgress()) {
                    traceEventEnd()
                }
                idx++
            }
        }
        // Warmup JIT
        runSubThreshold(30_000)
        val subSamples = DoubleArray(5)
        for (r in 0 until 5) {
            val t0 = System.nanoTime()
            runSubThreshold(subEvents)
            val dt = System.nanoTime() - t0
            subSamples[r] = dt.toDouble() / subEvents
        }
        subSamples.sort()
        val subMedian = subSamples[2]

        // 2. Mixed nested workload (767 events/screen, ~20% >= 1 ms, ~80% < 1 ms) repeated 100 screens.
        val screens = 100
        val eventsPerScreen = 767
        fun runMixedScreen() {
            // 153 groups of 5 nested events (1 root >= 1 ms, 4 sub-threshold children) + 2 sub-threshold leaves = 767
            for (g in 0 until 153) {
                if (isTraceInProgress()) traceEventStart(1, 0, -1, infos[0])
                for (c in 0 until 4) {
                    if (isTraceInProgress()) traceEventStart(2 + (c and 1), 0, -1, infos[1 + (c % 3)])
                    fakeMono += 300_000L // 0.3 ms (< 1 ms)
                    if (isTraceInProgress()) traceEventEnd()
                }
                if (isTraceInProgress()) traceEventEnd() // root dur = 1.2 ms (>= 1 ms)
            }
            for (tail in 0 until 2) {
                if (isTraceInProgress()) traceEventStart(3, 0, -1, infos[3])
                fakeMono += 50_000L
                if (isTraceInProgress()) traceEventEnd()
            }
            // Drain ring as sender thread would between screens
            recorder.spanRing()?.drain(512)
        }
        for (w in 0 until 30) runMixedScreen()
        val mixedSamples = DoubleArray(5)
        for (r in 0 until 5) {
            val t0 = System.nanoTime()
            for (s in 0 until screens) runMixedScreen()
            val dt = System.nanoTime() - t0
            mixedSamples[r] = dt.toDouble() / (screens * eventsPerScreen)
        }
        mixedSamples.sort()
        val mixedMedian = mixedSamples[2]

        // 3. Recording OFF fast path (isTraceInProgress() only).
        link.welcome(false)
        val offChecks = 500_000
        var offSink = 0
        fun runOff(count: Int): Int {
            var hits = 0
            for (i in 0 until count) {
                if (isTraceInProgress()) hits++
            }
            return hits
        }
        offSink += runOff(100_000)
        val offSamples = DoubleArray(5)
        for (r in 0 until 5) {
            val t0 = System.nanoTime()
            offSink += runOff(offChecks)
            val dt = System.nanoTime() - t0
            offSamples[r] = dt.toDouble() / offChecks
        }
        offSamples.sort()
        val offMedian = offSamples[2]

        println(
            "[ComposeTracerBenchmark] sub_threshold_ns_per_event=${"%.1f".format(subMedian)} " +
                "mixed_767_ns_per_event=${"%.1f".format(mixedMedian)} " +
                "mixed_767_us_per_screen=${"%.1f".format(mixedMedian * eventsPerScreen / 1_000.0)} " +
                "off_check_ns=${"%.1f".format(offMedian)} (offSink=$offSink)",
        )
    }

    private object DisabledTraceBridge : TraceBridge {
        override fun isEnabled(): Boolean = false
        override fun beginSection(name: String) = Unit
        override fun endSection() = Unit
        override fun beginAsyncSection(name: String, cookie: Int) = Unit
        override fun endAsyncSection(name: String, cookie: Int) = Unit
    }

    private companion object {
        val NOOP_TRACER = object : CompositionTracer {
            override fun traceEventStart(key: Int, dirty1: Int, dirty2: Int, info: String) = Unit
            override fun traceEventEnd() = Unit
            override fun isTraceInProgress(): Boolean = false
        }
    }
}
