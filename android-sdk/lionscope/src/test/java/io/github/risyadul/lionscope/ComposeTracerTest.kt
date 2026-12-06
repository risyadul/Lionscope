package io.github.risyadul.lionscope

import android.app.Application
import android.content.Context
import android.content.pm.ApplicationInfo
import androidx.compose.runtime.Composer
import androidx.compose.runtime.CompositionTracer
import androidx.compose.runtime.InternalComposeTracingApi
import androidx.compose.runtime.isTraceInProgress
import androidx.compose.runtime.traceEventEnd
import androidx.compose.runtime.traceEventStart
import io.github.risyadul.lionscope.probe.CalibrationResult
import io.github.risyadul.lionscope.probe.MethodLabelResolver
import io.github.risyadul.lionscope.probe.TimelineRecorder
import io.github.risyadul.lionscope.probe.TraceBridge
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.atomic.AtomicInteger

@OptIn(InternalComposeTracingApi::class)
class ComposeTracerTest {

    @After
    fun resetComposerTracer() {
        ComposeTracerSupport.resetForTesting()
        Composer.setTracer(NOOP_TRACER)
    }

    @Test
    fun composeRuntimeDispatchesNestedComposeSpansAndPerComposableCountsThroughTimelineRecorder() {
        var mono = 10_000_000_000L
        var wall = 1_792_516_400_000L
        val trace = FakeTraceBridge(enabled = false)
        val recorder = newRecorder(
            nanoTime = { mono },
            wallClock = { wall },
            traceBridge = trace,
        )
        recorder.confirmMainProcess()
        val link = FakeLink()
        recorder.attach(link)
        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        recorder.pumpOnce()
        link.v16Lines.clear()

        val installed = ComposeTracerSupport.install(
            appPackage = "com.example.shop",
            recorder = recorder,
            libraryForClass = ::fakeLibraryForClass,
            isLibraryLookupAvailable = { true },
        )
        assertTrue(installed)
        assertTrue(isTraceInProgress())

        val catalog = ScreenRef("catalog", "com.example.shop.ComposeShopActivity", ScreenKind.ACTIVITY)
        val product = ScreenRef("product/{id}", "com.example.shop.ComposeShopActivity", ScreenKind.ACTIVITY)
        recorder.onScreenTransition(wall, catalog, visit = 1, monoNs = mono)

        // Outer CatalogScreen (total 4.5 ms) -> ProductCard (2.5 ms) -> Material3 Button (1.5 ms) + ToastHost (0.3 ms)
        traceEventStart(1001, 0, -1, "com.example.shop.CatalogScreen (Shop.kt:45)")
        mono += 200_000L
        traceEventStart(1002, 0, -1, "com.example.shop.ProductCard (Shop.kt:75)")
        mono += 500_000L
        traceEventStart(1003, 0, -1, "androidx.compose.material3.Button (Button.kt:121)")
        mono += 1_500_000L
        traceEventEnd() // Button: 1.5 ms >= 1 ms
        mono += 500_000L
        traceEventEnd() // ProductCard: 2.5 ms >= 1 ms
        mono += 100_000L
        // ToastHost runs twice below the 1 ms threshold: excluded from spans, counted in methodStats.
        traceEventStart(1004, 0, -1, "com.example.shop.ToastHost (Shop.kt:70)")
        mono += 300_000L
        traceEventEnd() // ToastHost #1: 0.3 ms < 1 ms
        mono += 100_000L
        traceEventStart(1004, 0, -1, "com.example.shop.ToastHost (Shop.kt:70)")
        mono += 400_000L
        traceEventEnd() // ToastHost #2: 0.4 ms < 1 ms
        mono += 900_000L
        traceEventEnd() // CatalogScreen: 4.5 ms >= 1 ms

        // Transition visit 1 -> visit 2 triggers per-visit methodStats flush alongside spans.
        mono += 1_000_000L
        wall += 10L
        recorder.onScreenTransition(wall, product, visit = 2, monoNs = mono)
        recorder.pumpOnce()

        val messages = link.v16Lines.map { TestJson.parse(it) as Map<*, *> }
        val spansMsg = messages.firstOrNull { it["type"] == "spans" }
        assertNotNull("expected spans message", spansMsg)
        @Suppress("UNCHECKED_CAST")
        val spans = spansMsg!!["spans"] as List<Map<*, *>>
        assertEquals(3, spans.size)

        val byName = spans.associateBy { it["name"] as String }
        val catalogSpan = checkNotNull(byName["com.example.shop.CatalogScreen (Shop.kt:45)"])
        val cardSpan = checkNotNull(byName["com.example.shop.ProductCard (Shop.kt:75)"])
        val buttonSpan = checkNotNull(byName["androidx.compose.material3.Button (Button.kt:121)"])
        assertNull("sub-threshold composable must not emit a span", byName["com.example.shop.ToastHost (Shop.kt:70)"])

        assertEquals("compose", catalogSpan["kind"])
        assertEquals("com.example.shop", catalogSpan["lib"])
        assertEquals("main", catalogSpan["thread"])
        assertEquals("4500000", catalogSpan["durNs"])
        assertEquals(1.0, catalogSpan["visit"])
        assertNull(catalogSpan["parent"])
        assertNull(catalogSpan["sectioned"])

        assertEquals("compose", cardSpan["kind"])
        assertEquals("com.example.shop", cardSpan["lib"])
        assertEquals("2500000", cardSpan["durNs"])
        assertEquals(1.0, cardSpan["visit"])
        assertEquals(catalogSpan["id"], cardSpan["parent"])

        assertEquals("compose", buttonSpan["kind"])
        assertEquals("androidx.compose.material3:material3-android", buttonSpan["lib"])
        assertEquals("1500000", buttonSpan["durNs"])
        assertEquals(1.0, buttonSpan["visit"])
        assertEquals(cardSpan["id"], buttonSpan["parent"])

        // Per-composable counts in methodStats include ALL 4 composables (including sub-threshold ToastHost).
        val statsMsg = messages.firstOrNull { it["type"] == "methodStats" }
        assertNotNull("expected methodStats message", statsMsg)
        assertEquals(1.0, statsMsg!!["visit"])
        assertEquals(false, statsMsg["truncated"])
        assertEquals("Compose counts must not inflate probe calls", 0.0, statsMsg["calls"])
        @Suppress("UNCHECKED_CAST")
        val rows = statsMsg["rows"] as List<Map<*, *>>
        assertEquals(4, rows.size)
        val rowsByMethod = rows.associateBy { it["method"] as String }
        assertEquals(1.0, rowsByMethod["com.example.shop.CatalogScreen (Shop.kt:45)"]!!["count"])
        assertEquals("4500000", rowsByMethod["com.example.shop.CatalogScreen (Shop.kt:45)"]!!["totalNs"])
        assertEquals(2.0, rowsByMethod["com.example.shop.ToastHost (Shop.kt:70)"]!!["count"])
        assertEquals("700000", rowsByMethod["com.example.shop.ToastHost (Shop.kt:70)"]!!["totalNs"])
        assertEquals("400000", rowsByMethod["com.example.shop.ToastHost (Shop.kt:70)"]!!["maxNs"])
        assertEquals("androidx.compose.material3:material3-android", rowsByMethod["androidx.compose.material3.Button (Button.kt:121)"]!!["lib"])

        // Visit 2: only ProductScreen runs -> visit 2 methodStats diffs against visit 1 cleanly.
        link.v16Lines.clear()
        traceEventStart(1005, 0, -1, "com.example.shop.ProductScreen (Shop.kt:89)")
        mono += 1_200_000L
        traceEventEnd()
        mono += 1_000_000L
        wall += 10L
        recorder.onScreenTransition(wall, catalog, visit = 3, monoNs = mono)
        recorder.pumpOnce()

        val visit2Stats = link.v16Lines
            .map { TestJson.parse(it) as Map<*, *> }
            .first { it["type"] == "methodStats" }
        assertEquals(2.0, visit2Stats["visit"])
        @Suppress("UNCHECKED_CAST")
        val visit2Rows = visit2Stats["rows"] as List<Map<*, *>>
        assertEquals(1, visit2Rows.size)
        assertEquals("com.example.shop.ProductScreen (Shop.kt:89)", visit2Rows[0]["method"])
        assertEquals(1.0, visit2Rows[0]["count"])
        assertEquals("1200000", visit2Rows[0]["totalNs"])
    }

    @Test
    fun emitsTraceSectionsWhenTraceEnabledAndSuppressesWhenDisabled() {
        var mono = 30_000_000_000L
        val trace = FakeTraceBridge(enabled = true)
        val recorder = newRecorder(nanoTime = { mono }, traceBridge = trace)
        recorder.confirmMainProcess()
        val link = FakeLink()
        recorder.attach(link)
        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        recorder.pumpOnce()
        link.v16Lines.clear()

        ComposeTracerSupport.install(
            appPackage = "com.example.shop",
            recorder = recorder,
            libraryForClass = ::fakeLibraryForClass,
            isLibraryLookupAvailable = { true },
        )

        val longComposable = "com.example.shop." + "VeryLongComposableName".repeat(8) + " (Shop.kt:99)"
        traceEventStart(10, 0, -1, longComposable)
        mono += 200_000L
        traceEventStart(11, 0, -1, "com.example.shop.FastChild (Shop.kt:105)")
        mono += 100_000L
        traceEventEnd()
        mono += 1_500_000L
        traceEventEnd()
        recorder.pumpOnce()

        assertEquals(4, trace.events.size)
        assertTrue(trace.events[0].startsWith("begin:"))
        assertEquals(127, trace.events[0].removePrefix("begin:").length)
        assertEquals("begin:com.example.shop.FastChild (Shop.kt:105)", trace.events[1])
        assertEquals("end", trace.events[2])
        assertEquals("end", trace.events[3])

        val spansMsg = link.v16Lines.map { TestJson.parse(it) as Map<*, *> }.first { it["type"] == "spans" }
        @Suppress("UNCHECKED_CAST")
        val spans = spansMsg["spans"] as List<Map<*, *>>
        assertEquals(1, spans.size)
        assertEquals(true, spans[0]["sectioned"])
        assertEquals(longComposable, spans[0]["name"])
    }

    @Test
    fun startupBufferCapturesComposeSpansAndFlushesOnlyToVerifiedV16Session() {
        var mono = 40_000_000_000L
        var wall = 1_792_516_600_000L
        val recorder = newRecorder(nanoTime = { mono }, wallClock = { wall })
        recorder.confirmMainProcess()
        assertEquals(TimelineRecorder.Mode.STARTUP_BUFFERING, recorder.mode)

        ComposeTracerSupport.install(
            appPackage = "com.example.shop",
            recorder = recorder,
            libraryForClass = ::fakeLibraryForClass,
            isLibraryLookupAvailable = { true },
        )
        assertTrue(isTraceInProgress())

        recorder.onScreenTransition(wall, ScreenRef("catalog", "a.A", ScreenKind.ACTIVITY), visit = 1, monoNs = mono)
        traceEventStart(50, 0, -1, "com.example.shop.CatalogScreen (Shop.kt:45)")
        mono += 2_000_000L
        traceEventEnd()
        recorder.onScreenTransition(wall + 5L, ScreenRef("product", "a.B", ScreenKind.ACTIVITY), visit = 2, monoNs = mono + 500_000L)
        recorder.pumpOnce()

        val link = FakeLink()
        recorder.attach(link)

        // Unproven, inspect-only, and v15 links receive nothing.
        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = false)
        recorder.pumpOnce()
        assertTrue(link.v16Lines.isEmpty())

        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = true, proven = true)
        recorder.pumpOnce()
        assertTrue(link.v16Lines.isEmpty())

        link.welcome(true, version = DEVICE_PROTOCOL_V15, inspectOnly = false, proven = true)
        recorder.pumpOnce()
        assertTrue(link.v16Lines.isEmpty())

        // Verified v16 profiling session receives startup compose spans and startup methodStats.
        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        recorder.pumpOnce()

        val parsed = link.v16Lines.map { TestJson.parse(it) as Map<*, *> }
        val spansMsg = parsed.first { it["type"] == "spans" }
        @Suppress("UNCHECKED_CAST")
        val span = (spansMsg["spans"] as List<Map<*, *>>).single()
        assertEquals("compose", span["kind"])
        assertEquals(true, span["startup"])
        assertEquals("com.example.shop.CatalogScreen (Shop.kt:45)", span["name"])

        val statsMsg = parsed.first { it["type"] == "methodStats" }
        @Suppress("UNCHECKED_CAST")
        val row = (statsMsg["rows"] as List<Map<*, *>>).single()
        assertEquals("com.example.shop.CatalogScreen (Shop.kt:45)", row["method"])
        assertEquals(1.0, row["count"])
    }

    @Test
    fun recordingTurningOffMidCompositionDrainsOpenFramesAndClosesTraceSections() {
        var mono = 50_000_000_000L
        val trace = FakeTraceBridge(enabled = true)
        val recorder = newRecorder(nanoTime = { mono }, traceBridge = trace)
        recorder.confirmMainProcess()
        val link = FakeLink()
        recorder.attach(link)
        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        recorder.pumpOnce()
        link.v16Lines.clear()

        val tracer = ComposeTracerInstaller.install(
            appPackage = "com.example.shop",
            recorder = recorder,
            libraryForClass = ::fakeLibraryForClass,
            isLibraryLookupAvailable = { true },
        )

        traceEventStart(1, 0, -1, "com.example.shop.Outer (Shop.kt:1)")
        mono += 500_000L
        traceEventStart(2, 0, -1, "com.example.shop.Inner (Shop.kt:2)")
        assertEquals(2, tracer.currentDepthForTest())
        assertTrue(recorder.semanticSpans.activeParentIdFor(mono) > 0)

        // Session ends mid-composition: mode becomes OFF.
        link.welcome(false)
        assertEquals(TimelineRecorder.Mode.OFF, recorder.mode)

        // isTraceInProgress() stays true on this thread while open frames drain.
        assertTrue(isTraceInProgress())

        // A new child starts after turn-off: counted in skippedDepth, opens NO Trace section.
        traceEventStart(3, 0, -1, "com.example.shop.AfterOff (Shop.kt:3)")
        assertEquals(2, tracer.currentDepthForTest())
        assertEquals(1, tracer.currentSkippedDepthForTest())
        mono += 2_000_000L
        traceEventEnd() // AfterOff
        assertEquals(0, tracer.currentSkippedDepthForTest())

        // Inner and Outer drain cleanly and close their Trace sections + ActiveStack.
        mono += 2_000_000L
        traceEventEnd() // Inner
        assertEquals(1, tracer.currentDepthForTest())
        assertTrue(isTraceInProgress())

        mono += 2_000_000L
        traceEventEnd() // Outer
        assertEquals(0, tracer.currentDepthForTest())
        assertFalse("once open frames drained while off, isTraceInProgress must return false", isTraceInProgress())
        assertEquals(0, recorder.semanticSpans.activeParentIdFor(mono))
        assertEquals(listOf("begin:com.example.shop.Outer (Shop.kt:1)", "begin:com.example.shop.Inner (Shop.kt:2)", "end", "end"), trace.events)
        assertEquals(0, recorder.spanRing()!!.size())
    }

    @Test
    fun recordingTurningOnMidCompositionTreatsUnmatchedEndAsSafeNoOp() {
        var mono = 60_000_000_000L
        val recorder = newRecorder(nanoTime = { mono }, startupWindowMs = 10L)
        recorder.confirmMainProcess()
        // Expire startup window so mode starts OFF.
        mono += 20_000_000L
        recorder.pumpOnce()
        assertEquals(TimelineRecorder.Mode.OFF, recorder.mode)

        val tracer = ComposeTracerInstaller.install(
            appPackage = "com.example.shop",
            recorder = recorder,
            libraryForClass = ::fakeLibraryForClass,
            isLibraryLookupAvailable = { true },
        )
        assertFalse(isTraceInProgress())

        // Outer entered while OFF (traceEventStart was not called). Now a session starts mid-composition.
        val link = FakeLink()
        recorder.attach(link)
        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        assertTrue(isTraceInProgress())

        // Inner enters and exits while ON -> recorded cleanly.
        traceEventStart(10, 0, -1, "com.example.shop.Inner (Shop.kt:10)")
        mono += 2_000_000L
        traceEventEnd()

        // Outer exits while ON -> unmatched traceEventEnd must be a safe no-op.
        traceEventEnd()
        assertEquals(0, tracer.currentDepthForTest())
        assertEquals(0, tracer.currentSkippedDepthForTest())

        recorder.pumpOnce()
        val spansMsg = link.v16Lines.map { TestJson.parse(it) as Map<*, *> }.first { it["type"] == "spans" }
        @Suppress("UNCHECKED_CAST")
        val spans = spansMsg["spans"] as List<Map<*, *>>
        assertEquals(1, spans.size)
        assertEquals("com.example.shop.Inner (Shop.kt:10)", spans[0]["name"])
    }

    @Test
    fun stackDepthCapMaintainsLifoBalance() {
        var mono = 70_000_000_000L
        val recorder = newRecorder(nanoTime = { mono })
        recorder.confirmMainProcess()

        val tracer = ComposeTracerInstaller.install(
            appPackage = "com.example.shop",
            recorder = recorder,
            libraryForClass = ::fakeLibraryForClass,
            isLibraryLookupAvailable = { true },
        )

        val totalDepth = LionscopeCompositionTracer.MAX_STACK_DEPTH + 5
        for (i in 1..totalDepth) {
            traceEventStart(i, 0, -1, "com.example.shop.Level$i (Shop.kt:$i)")
            mono += 10_000L
        }
        assertEquals(LionscopeCompositionTracer.MAX_STACK_DEPTH, tracer.currentDepthForTest())
        assertEquals(5, tracer.currentSkippedDepthForTest())

        for (i in 1..totalDepth) {
            mono += 10_000L
            traceEventEnd()
        }
        assertEquals(0, tracer.currentDepthForTest())
        assertEquals(0, tracer.currentSkippedDepthForTest())
    }

    @Test
    fun anotherTracerReplacingLionscopeConflictsCleanlyLikeRuntimeTracing() {
        var mono = 80_000_000_000L
        val recorder = newRecorder(nanoTime = { mono })
        recorder.confirmMainProcess()

        ComposeTracerSupport.install(
            appPackage = "com.example.shop",
            recorder = recorder,
            libraryForClass = ::fakeLibraryForClass,
            isLibraryLookupAvailable = { true },
        )

        val otherEvents = ArrayList<String>()
        Composer.setTracer(
            object : CompositionTracer {
                override fun traceEventStart(key: Int, dirty1: Int, dirty2: Int, info: String) {
                    otherEvents += "start:$info"
                }

                override fun traceEventEnd() {
                    otherEvents += "end"
                }

                override fun isTraceInProgress(): Boolean = true
            },
        )

        traceEventStart(1, 0, -1, "com.example.shop.Card (Shop.kt:5)")
        mono += 3_000_000L
        traceEventEnd()

        assertEquals(listOf("start:com.example.shop.Card (Shop.kt:5)", "end"), otherEvents)
        assertEquals(0, recorder.spanRing()!!.size())
        assertNull(recorder.composeStatsTable())
    }

    @Test
    fun failureInsideLookupIsContainedAndLoggedOnce() {
        var mono = 90_000_000_000L
        val recorder = newRecorder(nanoTime = { mono })
        recorder.confirmMainProcess()

        var failureCount = 0
        val tracer = LionscopeCompositionTracer(
            appPackage = "com.example.shop",
            recorder = recorder,
            libraryForClass = { throw IllegalStateException("boom") },
            isLibraryLookupAvailable = { true },
            onFailure = { failureCount++ },
        )
        Composer.setTracer(tracer)

        // Repeated failures never propagate to Compose and log only once.
        traceEventStart(1, 0, -1, "com.example.shop.A (Shop.kt:1)")
        traceEventEnd()
        traceEventStart(2, 0, -1, "com.example.shop.B (Shop.kt:2)")
        traceEventEnd()

        assertEquals(1, failureCount)
        assertEquals(0, tracer.currentDepthForTest())
    }

    @Test
    fun parserHandlesAppExternalLocalAnonymousBlankAndControlChars() {
        val external = ComposeTraceParser.parse(
            key = 1,
            info = "androidx.compose.material3.Button.<anonymous> (Button.kt:121)",
            appPackage = "com.example.shop",
            libraryForClass = ::fakeLibraryForClass,
            isLibraryLookupAvailable = { true },
        )
        assertEquals("androidx.compose.material3.Button.<anonymous> (Button.kt:121)", external.name)
        assertEquals("androidx.compose.material3:material3-android", external.spanLib)
        assertEquals("androidx.compose.material3:material3-android", external.statsLib)

        val app = ComposeTraceParser.parse(
            key = 2,
            info = "com.example.shop.CatalogScreen (Shop.kt:45)",
            appPackage = "com.example.shop",
            libraryForClass = { null },
            isLibraryLookupAvailable = { false },
        )
        assertEquals("com.example.shop", app.spanLib)
        assertEquals("com.example.shop", app.statsLib)

        val localModule = ComposeTraceParser.parse(
            key = 3,
            info = "com.example.feature.CartRow (Cart.kt:18)",
            appPackage = "com.example.shop",
            libraryForClass = { null },
            isLibraryLookupAvailable = { true },
        )
        assertEquals("com.example.shop", localModule.spanLib)
        assertEquals("com.example.shop", localModule.statsLib)

        val unknownWithoutTable = ComposeTraceParser.parse(
            key = 4,
            info = "com.vendor.ui.Badge (Badge.kt:9)",
            appPackage = "com.example.shop",
            libraryForClass = { null },
            isLibraryLookupAvailable = { false },
        )
        assertNull(unknownWithoutTable.spanLib)
        assertEquals(MethodLabelResolver.UNKNOWN_LIBRARY, unknownWithoutTable.statsLib)

        val blank1 = ComposeTraceParser.parse(key = 11, info = "   \t\n  ", appPackage = "com.example.shop")
        val blank2 = ComposeTraceParser.parse(key = 22, info = "   ", appPackage = "com.example.shop")
        assertEquals("composable#11", blank1.name)
        assertEquals("composable#22", blank2.name)
        assertNull(blank1.spanLib)
        assertEquals(MethodLabelResolver.UNKNOWN_LIBRARY, blank1.statsLib)

        val dirty = ComposeTraceParser.parse(
            key = 5,
            info = "com.example.shop.Title\n\t  (Title.kt:7)",
            appPackage = "com.example.shop",
            libraryForClass = { null },
            isLibraryLookupAvailable = { false },
        )
        assertEquals("com.example.shop.Title (Title.kt:7)", dirty.name)
        assertEquals("com.example.shop", dirty.spanLib)
    }

    @Test
    fun ineligibleRecorderReportsNotEligibleAndDoesNotRecord() {
        val manualRecorder = TimelineRecorder(
            apiLevel = 36,
            readBuildInfoMainProcess = { null },
            readApi28ProcessName = { "com.example.manual" },
            tableBits = 6,
            ringCapacity = 16,
            runSenderThread = false,
            isMainThread = { true },
        )
        manualRecorder.confirmMainProcess()
        assertFalse(manualRecorder.isEligibleForTracing())
        assertFalse(manualRecorder.isRecording())
    }

    @Test
    fun subThresholdEventsNeverAllocateSpanIdsWhileAboveThresholdParentsStillLinkChildren() {
        var mono = 100_000_000_000L
        val recorder = newRecorder(nanoTime = { mono })
        recorder.confirmMainProcess()
        val link = FakeLink()
        recorder.attach(link)
        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        recorder.pumpOnce()
        link.v16Lines.clear()

        ComposeTracerInstaller.install(
            appPackage = "com.example.shop",
            recorder = recorder,
            libraryForClass = ::fakeLibraryForClass,
            isLibraryLookupAvailable = { true },
        )

        // 200 nested sub-threshold pairs (< 1 ms): zero span IDs should be allocated from SpanRing.
        for (i in 1..200) {
            traceEventStart(1, 0, -1, "com.example.shop.OuterFast (Shop.kt:1)")
            mono += 100_000L
            traceEventStart(2, 0, -1, "com.example.shop.InnerFast (Shop.kt:2)")
            mono += 100_000L
            traceEventEnd()
            mono += 100_000L
            traceEventEnd()
        }
        val nextIdAfterSubThreshold = recorder.spanRing()!!.allocateSpanId()
        assertEquals(
            "sub-threshold composable events must not allocate span ids or contend on SpanRing lock",
            1,
            nextIdAfterSubThreshold,
        )

        // Now run an above-threshold nested Compose -> Compose -> DB chain and confirm lazy parent ID linking.
        traceEventStart(10, 0, -1, "com.example.shop.SlowRoot (Shop.kt:10)")
        mono += 200_000L
        traceEventStart(11, 0, -1, "com.example.shop.SlowChild (Shop.kt:20)")
        mono += 200_000L
        val dbToken = recorder.semanticSpans.beginSpan(SpanKind.DB, "SELECT 1", lib = "androidx.room:room-runtime")
        mono += 1_500_000L
        recorder.semanticSpans.endSpan(dbToken)
        mono += 200_000L
        traceEventEnd() // SlowChild: 1.9 ms
        mono += 200_000L
        traceEventEnd() // SlowRoot: 2.3 ms

        recorder.pumpOnce()
        val spansMsg = link.v16Lines.map { TestJson.parse(it) as Map<*, *> }.first { it["type"] == "spans" }
        @Suppress("UNCHECKED_CAST")
        val spans = (spansMsg["spans"] as List<Map<*, *>>).associateBy { it["name"] as String }
        val rootSpan = checkNotNull(spans["com.example.shop.SlowRoot (Shop.kt:10)"])
        val childSpan = checkNotNull(spans["com.example.shop.SlowChild (Shop.kt:20)"])
        val dbSpan = checkNotNull(spans["SELECT 1"])

        assertNull(rootSpan["parent"])
        assertEquals(rootSpan["id"], childSpan["parent"])
        assertEquals(childSpan["id"], dbSpan["parent"])
    }

    @Test
    fun chainsToPreExistingTracerWhenInstalledAfterAppOrRuntimeTracing() {
        var mono = 110_000_000_000L
        val recorder = newRecorder(nanoTime = { mono })
        recorder.confirmMainProcess()
        val link = FakeLink()
        recorder.attach(link)
        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        recorder.pumpOnce()
        link.v16Lines.clear()

        // Simulate runtime-tracing or an app tracer installed BEFORE Lionscope.
        var delegateEnabled = true
        val delegateEvents = ArrayList<String>()
        Composer.setTracer(
            object : CompositionTracer {
                override fun isTraceInProgress(): Boolean = delegateEnabled
                override fun traceEventStart(key: Int, dirty1: Int, dirty2: Int, info: String) {
                    delegateEvents += "start:$info"
                }

                override fun traceEventEnd() {
                    delegateEvents += "end"
                }
            },
        )

        val warnings = ArrayList<String>()
        val installed = ComposeTracerSupport.install(
            appPackage = "com.example.shop",
            recorder = recorder,
            libraryForClass = ::fakeLibraryForClass,
            isLibraryLookupAvailable = { true },
            onWarning = { warnings += it },
        )
        assertTrue(installed)
        assertTrue("successful reflective chaining must not warn: $warnings", warnings.isEmpty())

        // 1. Both Lionscope ON and delegate ON -> both receive callbacks.
        assertTrue(isTraceInProgress())
        traceEventStart(1, 0, -1, "com.example.shop.BothOn (Shop.kt:1)")
        mono += 2_000_000L
        traceEventEnd()
        assertEquals(listOf("start:com.example.shop.BothOn (Shop.kt:1)", "end"), delegateEvents)

        // 2. Lionscope ON, delegate OFF -> Lionscope records, delegate receives NO unexpected calls.
        delegateEvents.clear()
        delegateEnabled = false
        assertTrue(isTraceInProgress())
        traceEventStart(2, 0, -1, "com.example.shop.OnlyLionscope (Shop.kt:2)")
        mono += 2_000_000L
        traceEventEnd()
        assertTrue("delegate must not be called when its own isTraceInProgress is false", delegateEvents.isEmpty())

        recorder.pumpOnce()
        val spansMsg = link.v16Lines.map { TestJson.parse(it) as Map<*, *> }.first { it["type"] == "spans" }
        @Suppress("UNCHECKED_CAST")
        val names = (spansMsg["spans"] as List<Map<*, *>>).map { it["name"] }
        assertEquals(
            listOf("com.example.shop.BothOn (Shop.kt:1)", "com.example.shop.OnlyLionscope (Shop.kt:2)"),
            names,
        )

        // 3. Lionscope OFF, delegate ON -> isTraceInProgress is true, delegate receives callbacks, Lionscope records nothing.
        link.welcome(false)
        assertEquals(TimelineRecorder.Mode.OFF, recorder.mode)
        delegateEnabled = true
        assertTrue(isTraceInProgress())
        traceEventStart(3, 0, -1, "com.example.shop.OnlyDelegate (Shop.kt:3)")
        mono += 2_000_000L
        traceEventEnd()
        assertEquals(listOf("start:com.example.shop.OnlyDelegate (Shop.kt:3)", "end"), delegateEvents)
        assertEquals(0, recorder.spanRing()!!.size())

        // 4. Both OFF -> isTraceInProgress is false.
        delegateEnabled = false
        assertFalse(isTraceInProgress())
    }

    @Test
    fun reflectiveReadFailureLogsOneWarningAndInstallsSafelyWithoutChaining() {
        var mono = 120_000_000_000L
        val recorder = newRecorder(nanoTime = { mono })
        recorder.confirmMainProcess()

        val warnings = ArrayList<String>()
        ComposeTracerInstaller.install(
            appPackage = "com.example.shop",
            recorder = recorder,
            libraryForClass = ::fakeLibraryForClass,
            isLibraryLookupAvailable = { true },
            readExistingTracer = { ExistingTracerRead.Failed("NoSuchFieldException") },
            onWarning = { warnings += it },
        )

        assertEquals(1, warnings.size)
        assertTrue(warnings[0].contains("NoSuchFieldException"))
        assertTrue(isTraceInProgress())
        traceEventStart(1, 0, -1, "com.example.shop.FallbackOk (Shop.kt:1)")
        mono += 2_000_000L
        traceEventEnd()
        assertEquals(1, recorder.spanRing()!!.size())
    }

    @Test
    fun abortedCompositionRecoversOnFrameBoundaryRecordingRestartAndStaleAge() {
        var mono = 130_000_000_000L
        val trace = FakeTraceBridge(enabled = true)
        val recorder = newRecorder(nanoTime = { mono }, traceBridge = trace)
        recorder.confirmMainProcess()
        val link = FakeLink()
        recorder.attach(link)
        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        recorder.pumpOnce()
        link.v16Lines.clear()

        val tracer = ComposeTracerInstaller.install(
            appPackage = "com.example.shop",
            recorder = recorder,
            libraryForClass = ::fakeLibraryForClass,
            isLibraryLookupAvailable = { true },
        )

        // Case A: Composition throws (Root -> Child left unclosed), then main-thread frame boundary fires.
        traceEventStart(1, 0, -1, "com.example.shop.AbortedRoot (Shop.kt:1)")
        mono += 100_000L
        traceEventStart(2, 0, -1, "com.example.shop.AbortedChild (Shop.kt:2)")
        assertEquals(2, tracer.currentDepthForTest())

        tracer.onMainThreadFrameBoundary()
        assertEquals(0, tracer.currentDepthForTest())
        assertEquals("stale active stack must be unwound so later spans get no dangling parent", 0, recorder.semanticSpans.activeParentIdFor(mono))
        // R2-2: deferred reset must NOT call Trace.endSection() because Compose's own unwind already closed sections
        // and deferred endSection() calls would close unrelated open Trace sections on the thread.
        assertEquals(
            listOf(
                "begin:com.example.shop.AbortedRoot (Shop.kt:1)",
                "begin:com.example.shop.AbortedChild (Shop.kt:2)",
            ),
            trace.events,
        )

        // Subsequent DB span gets parent = null (not an emitted-never aborted Compose frame).
        val db = recorder.semanticSpans.beginSpan(SpanKind.DB, "SELECT * FROM catalog")
        mono += 2_000_000L
        recorder.semanticSpans.endSpan(db)
        recorder.pumpOnce()
        val dbSpan = (link.v16Lines.map { TestJson.parse(it) as Map<*, *> }.first { it["type"] == "spans" }["spans"] as List<*>)
            .single() as Map<*, *>
        assertNull(dbSpan["parent"])

        // Case B: Aborted composition followed by session stop + restart (recordingEpoch advances).
        link.v16Lines.clear()
        trace.events.clear()
        traceEventStart(3, 0, -1, "com.example.shop.ThrownBeforeRestart (Shop.kt:3)")
        assertEquals(1, tracer.currentDepthForTest())
        link.welcome(false)
        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        recorder.pumpOnce()
        link.v16Lines.clear()

        // New composition in restarted session unwinds stale frame before pushing FreshRoot.
        traceEventStart(4, 0, -1, "com.example.shop.FreshRoot (Shop.kt:4)")
        mono += 2_000_000L
        traceEventEnd()
        assertEquals(0, tracer.currentDepthForTest())
        recorder.pumpOnce()
        val freshSpan = (link.v16Lines.map { TestJson.parse(it) as Map<*, *> }.first { it["type"] == "spans" }["spans"] as List<*>)
            .single() as Map<*, *>
        assertEquals("com.example.shop.FreshRoot (Shop.kt:4)", freshSpan["name"])
        assertNull(freshSpan["parent"])

        // Case C: Aborted composition followed by recording turning OFF and stale age elapsing -> isTraceInProgress returns false.
        traceEventStart(5, 0, -1, "com.example.shop.ThrownWhileStopping (Shop.kt:5)")
        link.welcome(false)
        assertTrue("immediately after stop, open frame still awaits drain", isTraceInProgress())
        mono += LionscopeCompositionTracer.DEFAULT_STALE_FRAME_THRESHOLD_NS
        assertFalse("after stale threshold elapses, isTraceInProgress must self-heal to false", isTraceInProgress())
        assertEquals(0, tracer.currentDepthForTest())
        assertEquals(0, recorder.semanticSpans.activeParentIdFor(mono))
    }

    @Test
    fun lionscopeRuntimeInstallWiresComposeTracerWhenEligibleAndSkipsWhenIneligible() {
        // Kills mutant M8 (LionscopeRuntime.install never installing ComposeTracerSupport).
        val fakeApp = object : Application() {
            override fun getApplicationContext(): Context = this
            override fun getApplicationInfo() = ApplicationInfo().apply { flags = ApplicationInfo.FLAG_DEBUGGABLE }
            override fun getPackageName(): String = "com.example.shop"
        }

        var mono = 140_000_000_000L
        val eligibleRecorder = newRecorder(nanoTime = { mono })
        eligibleRecorder.confirmMainProcess()
        assertTrue(eligibleRecorder.isEligibleForTracing())

        val ineligibleRecorder = TimelineRecorder(
            apiLevel = 36,
            readBuildInfoMainProcess = { null },
            readApi28ProcessName = { "com.example.shop" },
            tableBits = 6,
            ringCapacity = 16,
            runSenderThread = false,
            isMainThread = { true },
        )
        ineligibleRecorder.confirmMainProcess()
        assertFalse(ineligibleRecorder.isEligibleForTracing())

        try {
            // Ineligible recorder: install must NOT install ComposeTracerSupport.
            LionscopeRuntime.resetForTesting()
            ComposeTracerSupport.resetForTesting()
            LionscopeRuntime.install(app = fakeApp, startLink = {}, recorder = ineligibleRecorder)
            assertFalse("ineligible recorder must not install Compose tracer", ComposeTracerSupport.installed)

            // Eligible recorder: install MUST wire ComposeTracerSupport and dispatch real Compose events.
            LionscopeRuntime.resetForTesting()
            ComposeTracerSupport.resetForTesting()
            LionscopeRuntime.install(app = fakeApp, startLink = {}, recorder = eligibleRecorder)
            assertTrue("eligible LionscopeRuntime.install must install Compose tracer", ComposeTracerSupport.installed)
            assertTrue(isTraceInProgress())

            traceEventStart(77, 0, -1, "com.example.shop.RuntimeWiredScreen (Shop.kt:77)")
            mono += 2_000_000L
            traceEventEnd()
            val drained = eligibleRecorder.spanRing()!!.drain(16)
            assertEquals(1, drained.spans.size)
            assertEquals("com.example.shop.RuntimeWiredScreen (Shop.kt:77)", drained.spans[0].name)
        } finally {
            LionscopeRuntime.resetForTesting()
            ComposeTracerSupport.resetForTesting()
        }
    }

    @Test
    fun sessionRestartResetsComposeStatsBaselineSoPriorCountsDoNotLeak() {
        // Kills mutant M10 (missing Compose baseline reset on fresh session start).
        var mono = 150_000_000_000L
        var wall = 1_792_517_000_000L
        val recorder = newRecorder(nanoTime = { mono }, wallClock = { wall }, startupWindowMs = 1_000L)
        recorder.confirmMainProcess()

        ComposeTracerInstaller.install(
            appPackage = "com.example.shop",
            recorder = recorder,
            libraryForClass = ::fakeLibraryForClass,
            isLibraryLookupAvailable = { true },
        )

        // 1. Record 5 invocations during startup window, then let the startup window expire without a session.
        for (i in 1..5) {
            traceEventStart(1, 0, -1, "com.example.shop.StaleStartup (Shop.kt:1)")
            mono += 2_000_000L
            traceEventEnd()
        }
        mono += 2_000_000_000L
        recorder.pumpOnce()
        assertEquals(TimelineRecorder.Mode.OFF, recorder.mode)

        // 2. Start session 1, record 3 invocations with NO visit transition, then end session 1.
        val link = FakeLink()
        recorder.attach(link)
        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        recorder.pumpOnce()
        for (i in 1..3) {
            traceEventStart(2, 0, -1, "com.example.shop.Session1Only (Shop.kt:2)")
            mono += 2_000_000L
            traceEventEnd()
        }
        link.welcome(false)
        link.v16Lines.clear()

        // 3. Start session 2: baseline must reset before visit 1 -> visit 2, so ONLY session 2's 1 call appears.
        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        recorder.pumpOnce()
        link.v16Lines.clear()

        recorder.onScreenTransition(wall, ScreenRef("catalog", "a.A", ScreenKind.ACTIVITY), visit = 1, monoNs = mono)
        traceEventStart(3, 0, -1, "com.example.shop.Session2Fresh (Shop.kt:3)")
        mono += 2_000_000L
        traceEventEnd()
        recorder.onScreenTransition(wall + 10L, ScreenRef("product", "a.B", ScreenKind.ACTIVITY), visit = 2, monoNs = mono + 500_000L)
        recorder.pumpOnce()

        val statsMsg = link.v16Lines.map { TestJson.parse(it) as Map<*, *> }.first { it["type"] == "methodStats" }
        @Suppress("UNCHECKED_CAST")
        val rows = statsMsg["rows"] as List<Map<*, *>>
        assertEquals(
            "counts from expired startup and session 1 must not leak into session 2",
            listOf("com.example.shop.Session2Fresh (Shop.kt:3)"),
            rows.map { it["method"] },
        )
        assertEquals(1.0, rows[0]["count"])
    }

    @Test
    fun metadataCacheBoundsAt4096AndSkipsReflectiveLookupOnOverflow() {
        // Kills mutant M11 (removed 4,096 metadata cache bound) and verifies finding 5 (zero reflective lookup on cache overflow).
        var mono = 160_000_000_000L
        var wall = 1_792_517_100_000L
        val recorder = newRecorder(nanoTime = { mono }, wallClock = { wall }, composeStatsMaxEntries = 8_192)
        recorder.confirmMainProcess()
        val link = FakeLink()
        recorder.attach(link)
        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        recorder.pumpOnce()
        link.v16Lines.clear()

        val lookupCalls = AtomicInteger(0)
        val tracer = LionscopeCompositionTracer(
            appPackage = "com.example.shop",
            recorder = recorder,
            libraryForClass = { symbol ->
                lookupCalls.incrementAndGet()
                fakeLibraryForClass(symbol)
            },
            isLibraryLookupAvailable = { true },
        )
        Composer.setTracer(tracer)

        val cap = LionscopeCompositionTracer.MAX_META_CACHE_ENTRIES
        recorder.onScreenTransition(wall, ScreenRef("catalog", "a.A", ScreenKind.ACTIVITY), visit = 1, monoNs = mono)
        for (i in 1..cap) {
            traceEventStart(i, 0, -1, "androidx.compose.material3.Comp$i (M3.kt:$i)")
            mono += 100_000L
            traceEventEnd()
        }
        assertEquals(cap, tracer.metaCacheSizeForTest())
        assertEquals(cap, lookupCalls.get())

        // Overflow calls beyond 4,096 must NOT grow the cache and must NOT invoke libraryForClass.
        traceEventStart(cap + 1, 0, -1, "androidx.compose.material3.OverflowLib (M3.kt:9999)")
        mono += 2_000_000L
        traceEventEnd()
        traceEventStart(cap + 2, 0, -1, "com.example.shop.OverflowApp (Shop.kt:9999)")
        mono += 2_000_000L
        traceEventEnd()

        assertEquals("metaCache must remain strictly capped at $cap", cap, tracer.metaCacheSizeForTest())
        assertEquals("overflow cache misses must not invoke reflective libraryForClass", cap, lookupCalls.get())

        recorder.onScreenTransition(wall + 50L, ScreenRef("detail", "a.B", ScreenKind.ACTIVITY), visit = 2, monoNs = mono + 500_000L)
        recorder.pumpOnce()

        val parsed = link.v16Lines.map { TestJson.parse(it) as Map<*, *> }
        val spans = parsed
            .filter { it["type"] == "spans" }
            .flatMap { @Suppress("UNCHECKED_CAST") (it["spans"] as List<Map<*, *>>) }
            .associateBy { it["name"] as String }

        val overflowLibSpan = checkNotNull(spans["androidx.compose.material3.OverflowLib (M3.kt:9999)"])
        assertNull("overflow external composable must omit span lib without reflective lookup", overflowLibSpan["lib"])

        val overflowAppSpan = checkNotNull(spans["com.example.shop.OverflowApp (Shop.kt:9999)"])
        assertEquals("com.example.shop", overflowAppSpan["lib"])

        val statsRows = parsed
            .first { it["type"] == "methodStats" }["rows"]
            .let { @Suppress("UNCHECKED_CAST") (it as List<Map<*, *>>) }
            .associateBy { it["method"] as String }
        assertEquals(
            MethodLabelResolver.UNKNOWN_LIBRARY,
            statsRows["androidx.compose.material3.OverflowLib (M3.kt:9999)"]!!["lib"],
        )
        assertEquals("com.example.shop", statsRows["com.example.shop.OverflowApp (Shop.kt:9999)"]!!["lib"])
    }

    @Test
    fun slowCompositionWithSixty100msChildrenKeepsRootAndAllParentLinks() {
        // R2-1 regression (reviewer probe P1a): 6 s live composition (60 x 100 ms children) must keep its root span
        // and never leave children pointing to an unemitted parent id.
        var mono = 200_000_000_000L
        var wall = 1_792_517_200_000L
        val recorder = newRecorder(nanoTime = { mono }, wallClock = { wall }, ringCapacity = 128)
        recorder.confirmMainProcess()
        val link = FakeLink()
        recorder.attach(link)
        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        recorder.pumpOnce()
        link.v16Lines.clear()

        ComposeTracerInstaller.install(
            appPackage = "com.example.shop",
            recorder = recorder,
            libraryForClass = ::fakeLibraryForClass,
            isLibraryLookupAvailable = { true },
        )

        recorder.onScreenTransition(wall, ScreenRef("catalog", "a.A", ScreenKind.ACTIVITY), visit = 1, monoNs = mono)
        traceEventStart(1, 0, -1, "com.example.shop.SlowRoot (Shop.kt:1)")
        for (i in 1..60) {
            traceEventStart(100 + i, 0, -1, "com.example.shop.Row$i (Shop.kt:${100 + i})")
            mono += 100_000_000L
            traceEventEnd()
        }
        traceEventEnd()
        recorder.onScreenTransition(wall + 6_000L, ScreenRef("detail", "a.B", ScreenKind.ACTIVITY), visit = 2, monoNs = mono + 1_000_000L)
        recorder.pumpOnce()

        val parsed = link.v16Lines.map { TestJson.parse(it) as Map<*, *> }
        val spans = parsed
            .filter { it["type"] == "spans" }
            .flatMap { @Suppress("UNCHECKED_CAST") (it["spans"] as List<Map<*, *>>) }
        assertEquals(61, spans.size)
        val root = spans.firstOrNull { it["name"] == "com.example.shop.SlowRoot (Shop.kt:1)" }
        assertNotNull("6 s first composition must still record its root span", root)
        assertNull(root!!["parent"])
        val children = spans.filter { it !== root }
        assertEquals(60, children.size)
        for (child in children) {
            assertEquals("every child must point to SlowRoot's emitted id", root["id"], child["parent"])
        }
        val statsRows = parsed
            .first { it["type"] == "methodStats" }["rows"]
            .let { @Suppress("UNCHECKED_CAST") (it as List<Map<*, *>>) }
            .associateBy { it["method"] as String }
        assertNotNull("SlowRoot must also be counted in methodStats", statsRows["com.example.shop.SlowRoot (Shop.kt:1)"])
    }

    @Test
    fun slowCompositionWithSingle5500msChildKeepsRootAndSiblingParentLinks() {
        // R2-1 regression (reviewer probe P1b): one 5.5 s child followed by a sibling must keep root and parent links.
        var mono = 210_000_000_000L
        val recorder = newRecorder(nanoTime = { mono })
        recorder.confirmMainProcess()
        val link = FakeLink()
        recorder.attach(link)
        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        recorder.pumpOnce()
        link.v16Lines.clear()

        ComposeTracerInstaller.install(
            appPackage = "com.example.shop",
            recorder = recorder,
            libraryForClass = ::fakeLibraryForClass,
            isLibraryLookupAvailable = { true },
        )

        traceEventStart(1, 0, -1, "com.example.shop.SlowRoot (Shop.kt:1)")
        traceEventStart(2, 0, -1, "com.example.shop.HeavyChild (Shop.kt:2)")
        mono += 5_500_000_000L
        traceEventEnd()
        traceEventStart(3, 0, -1, "com.example.shop.NextChild (Shop.kt:3)")
        mono += 2_000_000L
        traceEventEnd()
        traceEventEnd()
        recorder.pumpOnce()

        val spans = link.v16Lines
            .map { TestJson.parse(it) as Map<*, *> }
            .filter { it["type"] == "spans" }
            .flatMap { @Suppress("UNCHECKED_CAST") (it["spans"] as List<Map<*, *>>) }
            .associateBy { it["name"] as String }
        val root = spans["com.example.shop.SlowRoot (Shop.kt:1)"]
        assertNotNull("composition with a 5.5 s child must still record its root", root)
        assertNull(root!!["parent"])
        assertEquals(root["id"], spans["com.example.shop.HeavyChild (Shop.kt:2)"]!!["parent"])
        assertEquals(root["id"], spans["com.example.shop.NextChild (Shop.kt:3)"]!!["parent"])
    }

    @Test
    fun rootBodyBlockingOver5sWhileRecordingKeepsRootAndChildLink() {
        // R3 Nit 1 (reviewer probe P1c / kills mutant A1): while recording, a root whose own body blocks for 5.5 s
        // before composing its first child must not be reset and must link the late child to the root.
        var mono = 250_000_000_000L
        val recorder = newRecorder(nanoTime = { mono })
        recorder.confirmMainProcess()
        val link = FakeLink()
        recorder.attach(link)
        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        recorder.pumpOnce()
        link.v16Lines.clear()

        ComposeTracerInstaller.install(
            appPackage = "com.example.shop",
            recorder = recorder,
            libraryForClass = ::fakeLibraryForClass,
            isLibraryLookupAvailable = { true },
        )

        traceEventStart(1, 0, -1, "com.example.shop.BlockingRoot (Shop.kt:1)")
        mono += 5_500_000_000L // root body itself blocks before composing its first child
        traceEventStart(2, 0, -1, "com.example.shop.LateChild (Shop.kt:2)")
        mono += 2_000_000L
        traceEventEnd()
        traceEventEnd()
        recorder.pumpOnce()

        val spans = link.v16Lines
            .map { TestJson.parse(it) as Map<*, *> }
            .filter { it["type"] == "spans" }
            .flatMap { @Suppress("UNCHECKED_CAST") (it["spans"] as List<Map<*, *>>) }
            .associateBy { it["name"] as String }
        val root = spans["com.example.shop.BlockingRoot (Shop.kt:1)"]
        assertNotNull("recording: a root whose own body blocks 5.5 s must not be reset", root)
        assertNull(root!!["parent"])
        assertEquals(root["id"], spans["com.example.shop.LateChild (Shop.kt:2)"]!!["parent"])
    }

    @Test
    fun offRecordingStaleAgeCountsFromLastEventNotRootStart() {
        // R3 Nit 1 (reviewer probe P1d / kills mutants A2 and A3): once recording stops mid-composition, the 5 s
        // stale-age threshold counts from the last event (including traceEventEnd), not from starts[0].
        var mono = 260_000_000_000L
        val recorder = newRecorder(nanoTime = { mono })
        recorder.confirmMainProcess()
        val link = FakeLink()
        recorder.attach(link)
        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        recorder.pumpOnce()
        link.v16Lines.clear()

        val tracer = ComposeTracerInstaller.install(
            appPackage = "com.example.shop",
            recorder = recorder,
            libraryForClass = ::fakeLibraryForClass,
            isLibraryLookupAvailable = { true },
        )

        traceEventStart(1, 0, -1, "com.example.shop.Root (Shop.kt:1)")
        mono += 100_000_000L
        traceEventStart(2, 0, -1, "com.example.shop.Child (Shop.kt:2)")
        link.welcome(false) // recording stops mid-composition
        mono += 4_800_000_000L
        traceEventEnd() // Child ends at +4.9 s (refreshes lastEventNs)
        mono += 300_000_000L // +5.2 s since Root start, 0.3 s since last event
        assertTrue("open root must survive: only 0.3 s since the last event", isTraceInProgress())
        assertEquals(1, tracer.currentDepthForTest())
        traceEventEnd()
        assertEquals(0, tracer.currentDepthForTest())
        assertFalse(isTraceInProgress())
    }

    @Test
    fun deferredStaleResetDoesNotCloseUnrelatedOpenTraceSection() {
        // R2-2 regression: deferred stale reset must only unwind stack entries and never call Trace.endSection().
        var mono = 220_000_000_000L
        val trace = FakeTraceBridge(enabled = true)
        val recorder = newRecorder(nanoTime = { mono }, traceBridge = trace)
        recorder.confirmMainProcess()
        val link = FakeLink()
        recorder.attach(link)
        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        recorder.pumpOnce()

        val tracer = ComposeTracerInstaller.install(
            appPackage = "com.example.shop",
            recorder = recorder,
            libraryForClass = ::fakeLibraryForClass,
            isLibraryLookupAvailable = { true },
        )

        traceEventStart(1, 0, -1, "com.example.shop.Aborted (Shop.kt:1)")
        trace.events.clear()

        // An unrelated Trace section is currently open on the thread when deferred reset fires.
        val unrelated = recorder.semanticSpans.beginSpan(SpanKind.TASK, "AppWork")
        assertEquals(listOf("begin:AppWork"), trace.events)

        tracer.onMainThreadFrameBoundary()
        assertEquals("deferred reset must not close unrelated open Trace section", listOf("begin:AppWork"), trace.events)

        mono += 2_000_000L
        recorder.semanticSpans.endSpan(unrelated)
        assertEquals(listOf("begin:AppWork", "end"), trace.events)
    }

    @Test
    fun abortedCompositionScrubsPhantomParentsAndUnwindsOnMainSchedulerTurn() {
        // R2-3 regression: an aborted composition unwinds on the next main Looper turn (even without a welcomed link
        // or ScreenTracker lifecycle) and scrubs buffered spans whose parent pointed at the aborted frame id.
        var mono = 230_000_000_000L
        val main = FakeScheduler()
        val recorder = newRecorder(nanoTime = { mono })
        recorder.confirmMainProcess()
        val link = FakeLink()
        recorder.attach(link)
        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        recorder.pumpOnce()
        link.v16Lines.clear()

        val tracer = ComposeTracerInstaller.install(
            appPackage = "com.example.shop",
            recorder = recorder,
            libraryForClass = ::fakeLibraryForClass,
            isLibraryLookupAvailable = { true },
            mainScheduler = main,
        )

        // Root starts -> ChildOK completes (allocating Root's lazy id = 1) -> Root aborts without traceEventEnd().
        traceEventStart(1, 0, -1, "com.example.shop.AbortedRoot (Shop.kt:1)")
        assertEquals("root composition must schedule a coalesced main-thread boundary check", 1, main.pendingCount)
        mono += 200_000L
        traceEventStart(2, 0, -1, "com.example.shop.ChildBeforeThrow (Shop.kt:2)")
        mono += 2_000_000L
        traceEventEnd()
        // AbortedRoot throws here and never calls traceEventEnd().

        // Next main Looper turn unwinds the aborted stack and scrubs ChildBeforeThrow's phantom parent from SpanRing.
        main.runPosted()
        assertEquals(0, tracer.currentDepthForTest())
        assertEquals(0, recorder.semanticSpans.activeParentIdFor(mono))

        // Subsequent DB span and new Compose composition see no leaked parent.
        val db = recorder.semanticSpans.beginSpan(SpanKind.DB, "SELECT 42")
        mono += 2_000_000L
        recorder.semanticSpans.endSpan(db)

        traceEventStart(3, 0, -1, "com.example.shop.NextRoot (Shop.kt:3)")
        mono += 2_000_000L
        traceEventEnd()

        recorder.pumpOnce()
        val spans = link.v16Lines
            .map { TestJson.parse(it) as Map<*, *> }
            .filter { it["type"] == "spans" }
            .flatMap { @Suppress("UNCHECKED_CAST") (it["spans"] as List<Map<*, *>>) }
        val emittedIds = spans.map { it["id"] }.toSet()
        assertEquals(3, spans.size)
        for (span in spans) {
            assertNull("no span may carry a phantom parent after aborted composition: $span", span["parent"])
            if (span["parent"] != null) {
                assertTrue(emittedIds.contains(span["parent"]))
            }
        }
    }

    @Test
    fun epochChangeResetDuringLiveCompositionKeepsChainedDelegateEndsBalanced() {
        // R2-4 regression: stopping and restarting Lionscope's session mid-composition must reset Lionscope's stack
        // without dropping the chained delegate's matching traceEventEnd() calls.
        var mono = 240_000_000_000L
        val recorder = newRecorder(nanoTime = { mono })
        recorder.confirmMainProcess()
        val link = FakeLink()
        recorder.attach(link)
        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        recorder.pumpOnce()
        link.v16Lines.clear()

        val delegateEvents = ArrayList<String>()
        Composer.setTracer(
            object : CompositionTracer {
                override fun isTraceInProgress(): Boolean = true
                override fun traceEventStart(key: Int, dirty1: Int, dirty2: Int, info: String) {
                    delegateEvents += "start:$info"
                }
                override fun traceEventEnd() {
                    delegateEvents += "end"
                }
            },
        )
        ComposeTracerInstaller.install(
            appPackage = "com.example.shop",
            recorder = recorder,
            libraryForClass = ::fakeLibraryForClass,
            isLibraryLookupAvailable = { true },
        )

        traceEventStart(1, 0, -1, "com.example.shop.Outer (Shop.kt:1)")
        mono += 500_000L

        // Session restarts mid-composition -> recordingEpoch increments.
        link.welcome(false)
        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        recorder.pumpOnce()
        link.v16Lines.clear()

        traceEventStart(2, 0, -1, "com.example.shop.Inner (Shop.kt:2)")
        mono += 2_000_000L
        traceEventEnd() // Inner
        mono += 500_000L
        traceEventEnd() // Outer

        assertEquals(
            listOf(
                "start:com.example.shop.Outer (Shop.kt:1)",
                "start:com.example.shop.Inner (Shop.kt:2)",
                "end",
                "end",
            ),
            delegateEvents,
        )
        recorder.pumpOnce()
        val spans = link.v16Lines
            .map { TestJson.parse(it) as Map<*, *> }
            .filter { it["type"] == "spans" }
            .flatMap { @Suppress("UNCHECKED_CAST") (it["spans"] as List<Map<*, *>>) }
        assertEquals(listOf("com.example.shop.Inner (Shop.kt:2)"), spans.map { it["name"] })
        assertNull(spans.single()["parent"])
    }

    @Test
    fun delegateStackPast512LevelsMaintainsExactEndAlignment() {
        // R2-5 regression: nesting beyond MAX_DELEGATE_STACK_DEPTH (512) must track overflow depth so outer frames
        // still receive their exact matching traceEventEnd() calls.
        var mono = 250_000_000_000L
        val recorder = newRecorder(nanoTime = { mono })
        recorder.confirmMainProcess()

        var delegateEnabled = true
        var delegateStarts = 0
        var delegateEnds = 0
        val delegateEndsAtDepth = ArrayList<Int>()
        var currentLevel = 0
        Composer.setTracer(
            object : CompositionTracer {
                override fun isTraceInProgress(): Boolean = delegateEnabled
                override fun traceEventStart(key: Int, dirty1: Int, dirty2: Int, info: String) {
                    delegateStarts++
                }
                override fun traceEventEnd() {
                    delegateEnds++
                    delegateEndsAtDepth += currentLevel
                }
            },
        )
        ComposeTracerInstaller.install(
            appPackage = "com.example.shop",
            recorder = recorder,
            libraryForClass = ::fakeLibraryForClass,
            isLibraryLookupAvailable = { true },
        )

        val maxDelegate = LionscopeCompositionTracer.MAX_DELEGATE_STACK_DEPTH
        val forwardedPrefix = maxDelegate - 12 // 500 forwarded, 12 non-forwarded, 8 overflowed
        val totalLevels = maxDelegate + 8
        for (level in 1..totalLevels) {
            currentLevel = level
            // Enabled for 1..500, disabled for 501..512, enabled again past 512 (must be skipped due to cap).
            delegateEnabled = level <= forwardedPrefix || level > maxDelegate
            traceEventStart(level, 0, -1, "com.example.shop.Depth$level (Shop.kt:$level)")
            mono += 1_000L
        }
        assertEquals(forwardedPrefix, delegateStarts)

        for (level in totalLevels downTo 1) {
            currentLevel = level
            traceEventEnd()
        }
        assertEquals(forwardedPrefix, delegateEnds)
        assertEquals("first delegate end must match level $forwardedPrefix, not an unforwarded/overflow level", forwardedPrefix, delegateEndsAtDepth.first())
        assertEquals("last delegate end must match level 1", 1, delegateEndsAtDepth.last())
    }

    @Test
    fun composeSpansAttachCausalVisitOnlyOnMainThreadWithActiveVisit() {
        // R2-8 regression (ADR 0005 / #108): main-thread spans capture currentVisitId at span start (>= 1),
        // and omit visit (null, never 0) when outside a visit or off the main thread.
        var mono = 260_000_000_000L
        var wall = 1_792_517_400_000L
        var onMain = true
        val recorder = TimelineRecorder(
            nanoTime = { mono },
            wallClock = { wall },
            apiLevel = 36,
            readBuildInfoMainProcess = { "com.example.shop" },
            readApi28ProcessName = { "com.example.shop" },
            tableBits = 6,
            ringCapacity = 64,
            calibrator = { CalibrationResult(coarseNsPerCall = 4.5, nanoNsPerCall = 25.0) },
            runSenderThread = false,
            isMainThread = { onMain },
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
            libraryForClass = ::fakeLibraryForClass,
            isLibraryLookupAvailable = { true },
        )

        // 1. Main thread before any visit -> visit omitted (null).
        traceEventStart(1, 0, -1, "com.example.shop.BeforeVisit (Shop.kt:1)")
        mono += 2_000_000L
        traceEventEnd()

        // 2. Main thread starting in visit 1; transitions to visit 2 mid-composition -> retains start visit 1.
        recorder.onScreenTransition(wall, ScreenRef("catalog", "a.A", ScreenKind.ACTIVITY), visit = 1, monoNs = mono)
        traceEventStart(2, 0, -1, "com.example.shop.DuringVisit1 (Shop.kt:2)")
        mono += 1_000_000L
        recorder.onScreenTransition(wall + 5L, ScreenRef("detail", "a.B", ScreenKind.ACTIVITY), visit = 2, monoNs = mono)
        mono += 1_000_000L
        traceEventEnd()

        // 3. Background thread while visit 2 is active -> visit omitted (null).
        onMain = false
        traceEventStart(3, 0, -1, "com.example.shop.OffMainThread (Shop.kt:3)")
        mono += 2_000_000L
        traceEventEnd()

        // 4. Main thread in background (visit = null) -> visit omitted (null).
        onMain = true
        recorder.onScreenTransition(wall + 10L, null, visit = null, monoNs = mono)
        traceEventStart(4, 0, -1, "com.example.shop.InBackground (Shop.kt:4)")
        mono += 2_000_000L
        traceEventEnd()

        recorder.pumpOnce()
        val spans = link.v16Lines
            .map { TestJson.parse(it) as Map<*, *> }
            .filter { it["type"] == "spans" }
            .flatMap { @Suppress("UNCHECKED_CAST") (it["spans"] as List<Map<*, *>>) }
            .associateBy { it["name"] as String }

        assertNull(spans["com.example.shop.BeforeVisit (Shop.kt:1)"]!!["visit"])
        assertEquals(1.0, spans["com.example.shop.DuringVisit1 (Shop.kt:2)"]!!["visit"])
        assertNull(spans["com.example.shop.OffMainThread (Shop.kt:3)"]!!["visit"])
        assertNull(spans["com.example.shop.InBackground (Shop.kt:4)"]!!["visit"])
    }

    @Test
    fun screenTrackerEmitUnwindsAbortedComposeFrames() {
        // Kills mutant X12: ScreenTracker.emit() must call ComposeTracerSupport.onMainThreadFrameBoundary().
        var mono = 270_000_000_000L
        val recorder = newRecorder(nanoTime = { mono })
        recorder.confirmMainProcess()
        val link = FakeLink()
        recorder.attach(link)
        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        recorder.pumpOnce()
        link.v16Lines.clear()

        ComposeTracerSupport.install(
            appPackage = "com.example.shop",
            recorder = recorder,
            libraryForClass = ::fakeLibraryForClass,
            isLibraryLookupAvailable = { true },
        )

        val main = FakeScheduler()
        val tracker = ScreenTracker(link, main, hooksFactory = { null }, clock = { 1L })

        // Abort a composition without calling traceEventEnd().
        traceEventStart(1, 0, -1, "com.example.shop.AbortedInScreen (Shop.kt:1)")
        assertTrue("aborted frame should sit on active stack before ScreenTracker.emit()", recorder.semanticSpans.activeParentIdFor(mono) > 0)

        // ScreenTracker.emit() runs on a top-level main-thread post and must unwind the stale Compose frame.
        tracker.requestResolve()
        main.runPosted()

        assertEquals(0, recorder.semanticSpans.activeParentIdFor(mono))
        link.welcome(false)
        assertFalse("after ScreenTracker.emit unwound stale frame, isTraceInProgress must be false when off", isTraceInProgress())
    }

    @Test
    fun reinstallDoesNotChainToPreviousLionscopeTracer() {
        // Kills mutant X5 (reviewer probe P3): reinstalling must not chain to a prior LionscopeCompositionTracer.
        var mono = 280_000_000_000L
        val recorder = newRecorder(nanoTime = { mono })
        recorder.confirmMainProcess()
        val link = FakeLink()
        recorder.attach(link)
        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        recorder.pumpOnce()
        link.v16Lines.clear()

        ComposeTracerInstaller.install("com.example.shop", recorder, ::fakeLibraryForClass, { true })
        ComposeTracerInstaller.install("com.example.shop", recorder, ::fakeLibraryForClass, { true })

        traceEventStart(1, 0, -1, "com.example.shop.Once (Shop.kt:1)")
        mono += 2_000_000L
        traceEventEnd()
        recorder.pumpOnce()

        val names = link.v16Lines
            .map { TestJson.parse(it) as Map<*, *> }
            .filter { it["type"] == "spans" }
            .flatMap { @Suppress("UNCHECKED_CAST") (it["spans"] as List<Map<*, *>>) }
            .map { it["name"] }
        assertEquals(listOf("com.example.shop.Once (Shop.kt:1)"), names)
    }

    private fun newRecorder(
        nanoTime: () -> Long,
        wallClock: () -> Long = { 1_792_516_400_000L },
        startupWindowMs: Long = 30_000L,
        ringCapacity: Int = 64,
        composeStatsMaxEntries: Int = 64,
        traceBridge: TraceBridge = FakeTraceBridge(enabled = false),
    ): TimelineRecorder = TimelineRecorder(
        nanoTime = nanoTime,
        wallClock = wallClock,
        apiLevel = 36,
        readBuildInfoMainProcess = { "com.example.shop" },
        readApi28ProcessName = { "com.example.shop" },
        startupWindowMs = startupWindowMs,
        tableBits = 6,
        ringCapacity = ringCapacity,
        composeStatsMaxEntries = composeStatsMaxEntries,
        calibrator = { CalibrationResult(coarseNsPerCall = 4.5, nanoNsPerCall = 25.0) },
        traceBridge = traceBridge,
        runSenderThread = false,
        isMainThread = { true },
    )

    private fun fakeLibraryForClass(symbol: String): String? = when {
        symbol.startsWith("androidx.compose.material3.") -> "androidx.compose.material3:material3-android"
        symbol.startsWith("androidx.compose.foundation.") -> "androidx.compose.foundation:foundation-android"
        symbol.startsWith("androidx.navigation.compose.") -> "androidx.navigation:navigation-compose"
        else -> null
    }

    private class FakeTraceBridge(var enabled: Boolean) : TraceBridge {
        val events = ArrayList<String>()
        override fun isEnabled(): Boolean = enabled
        override fun beginSection(name: String) {
            events += "begin:$name"
        }
        override fun endSection() {
            events += "end"
        }
        override fun beginAsyncSection(name: String, cookie: Int) {
            events += "beginAsync:$name:$cookie"
        }
        override fun endAsyncSection(name: String, cookie: Int) {
            events += "endAsync:$name:$cookie"
        }
    }

    private companion object {
        val NOOP_TRACER = object : CompositionTracer {
            override fun traceEventStart(key: Int, dirty1: Int, dirty2: Int, info: String) = Unit
            override fun traceEventEnd() = Unit
            override fun isTraceInProgress(): Boolean = false
        }
    }
}
