package io.github.risyadul.lionscope.probe

import androidx.compose.runtime.Composer
import androidx.compose.runtime.CompositionTracer
import androidx.compose.runtime.InternalComposeTracingApi
import androidx.compose.runtime.traceEventEnd
import androidx.compose.runtime.traceEventStart
import io.github.risyadul.lionscope.ComposeTracerSupport
import io.github.risyadul.lionscope.DEVICE_PROTOCOL_V16
import io.github.risyadul.lionscope.FakeLink
import io.github.risyadul.lionscope.ScreenKind
import io.github.risyadul.lionscope.ScreenRef
import io.github.risyadul.lionscope.TestJson
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

class ComposeStatsTableTest {

    @OptIn(InternalComposeTracingApi::class)
    @After
    fun resetComposerTracer() {
        ComposeTracerSupport.resetForTesting()
        Composer.setTracer(
            object : CompositionTracer {
                override fun traceEventStart(key: Int, dirty1: Int, dirty2: Int, info: String) = Unit
                override fun traceEventEnd() = Unit
                override fun isTraceInProgress(): Boolean = false
            },
        )
    }

    @Test
    fun recordsCountsTotalsAndMaxesWithPerVisitDiffsAndBaselineReset() {
        val table = ComposeStatsTable(maxEntries = 16)
        val snap = ComposeStatsTable.Snapshotter(table)

        table.record("CatalogScreen", "com.example.CatalogScreen (Shop.kt:10)", "com.example", 2_000_000L)
        table.record("CatalogScreen", "com.example.CatalogScreen (Shop.kt:10)", "com.example", 5_000_000L)
        table.record("Button", "androidx.compose.material3.Button (Button.kt:121)", "androidx.compose.material3:material3-android", 800_000L)

        val visit1 = snap.snapshotDiff(maxRows = 10)
        assertFalse(visit1.truncated)
        assertEquals(0L, visit1.untrackedCalls)
        assertEquals(2, visit1.rows.size)
        assertEquals("com.example.CatalogScreen (Shop.kt:10)", visit1.rows[0].method)
        assertEquals("com.example", visit1.rows[0].lib)
        assertEquals(2L, visit1.rows[0].count)
        assertEquals(7_000_000L, visit1.rows[0].totalNs)
        assertEquals(5_000_000L, visit1.rows[0].maxNs)

        assertEquals("androidx.compose.material3.Button (Button.kt:121)", visit1.rows[1].method)
        assertEquals(1L, visit1.rows[1].count)
        assertEquals(800_000L, visit1.rows[1].totalNs)
        assertEquals(800_000L, visit1.rows[1].maxNs)

        // Visit 2: only CatalogScreen runs once for 1 ms; Button delta is 0 (omitted) and max resets.
        table.record("CatalogScreen", "com.example.CatalogScreen (Shop.kt:10)", "com.example", 1_000_000L)
        val visit2 = snap.snapshotDiff(maxRows = 10)
        assertEquals(1, visit2.rows.size)
        assertEquals(1L, visit2.rows[0].count)
        assertEquals(1_000_000L, visit2.rows[0].totalNs)
        assertEquals(1_000_000L, visit2.rows[0].maxNs)

        // advanceBaseline discards activity before the next visit without emitting it.
        table.record("CatalogScreen", "com.example.CatalogScreen (Shop.kt:10)", "com.example", 9_000_000L)
        snap.advanceBaseline()
        val visit3 = snap.snapshotDiff(maxRows = 10)
        assertTrue(visit3.rows.isEmpty())
    }

    @Test
    fun capacityCapStopsInsertingCountsUntrackedAndFlagsTruncated() {
        val table = ComposeStatsTable(maxEntries = 2)
        val snap = ComposeStatsTable.Snapshotter(table)

        table.record("A", "A", "app", 1_000_000L)
        table.record("B", "B", "app", 2_000_000L)
        assertTrue(table.isFull())
        assertEquals(2, table.usedEntryCount())

        // Existing entries still update; new keys count as untracked.
        table.record("A", "A", "app", 3_000_000L)
        table.record("C", "C", "app", 5_000_000L)
        table.record("D", "D", "app", 6_000_000L)

        val diff = snap.snapshotDiff(maxRows = 10)
        assertTrue(diff.truncated)
        assertEquals(2L, diff.untrackedCalls)
        assertEquals(listOf("A", "B"), diff.rows.map { it.method })
        assertEquals(2L, diff.rows[0].count)
        assertEquals(4_000_000L, diff.rows[0].totalNs)
        assertEquals(3_000_000L, diff.rows[0].maxNs)

        // Row limit also marks truncated even if table isn't full.
        val table2 = ComposeStatsTable(maxEntries = 8)
        val snap2 = ComposeStatsTable.Snapshotter(table2)
        table2.record("X", "X", "app", 100L)
        table2.record("Y", "Y", "app", 200L)
        val capped = snap2.snapshotDiff(maxRows = 1)
        assertTrue(capped.truncated)
        assertEquals(listOf("Y"), capped.rows.map { it.method })
    }

    @Test
    fun fullTableMarksTruncatedEvenWithZeroUntrackedCalls() {
        // Kills mutant M5 (truncated ignoring table.full when deltaUntracked == 0 and rows <= maxRows).
        val table = ComposeStatsTable(maxEntries = 2)
        val snap = ComposeStatsTable.Snapshotter(table)

        table.record("A", "A", "app", 1_000_000L)
        table.record("B", "B", "app", 2_000_000L)
        assertTrue(table.isFull())

        val visit1 = snap.snapshotDiff(maxRows = 10)
        assertEquals(0L, visit1.untrackedCalls)
        assertEquals(2, visit1.rows.size)
        assertTrue("full table must flag truncated even when untracked == 0", visit1.truncated)

        // Subsequent visit updating only 1 existing key still reports truncated because the table remains full.
        table.record("A", "A", "app", 500_000L)
        val visit2 = snap.snapshotDiff(maxRows = 10)
        assertEquals(0L, visit2.untrackedCalls)
        assertEquals(1, visit2.rows.size)
        assertTrue("full table must remain truncated on later visits", visit2.truncated)
    }

    @Test(timeout = 10_000)
    fun concurrentInsertsDeduplicateIntoSingleEntryPerKey() {
        val table = ComposeStatsTable(maxEntries = 16)
        val threads = 4
        val iterations = 500
        val start = CountDownLatch(1)
        val done = CountDownLatch(threads)

        for (t in 0 until threads) {
            Thread {
                start.await()
                for (i in 0 until iterations) {
                    table.record("Shared", "com.example.Shared (S.kt:1)", "com.example", 1_000L)
                }
                done.countDown()
            }.start()
        }
        start.countDown()
        assertTrue(done.await(5, TimeUnit.SECONDS))

        assertEquals(1, table.usedEntryCount())
        val diff = ComposeStatsTable.Snapshotter(table).snapshotDiff(maxRows = 10)
        assertEquals(1, diff.rows.size)
        assertEquals((threads * iterations).toLong(), diff.rows[0].count)
        assertEquals(threads * iterations * 1_000L, diff.rows[0].totalNs)
    }

    @OptIn(InternalComposeTracingApi::class)
    @Test
    fun mergesComposeCountsWithMethodProbeRowsWithoutInflatingProbeCalls() {
        var mono = 20_000_000_000L
        var wall = 1_792_516_500_000L
        val recorder = TimelineRecorder(
            nanoTime = { mono },
            wallClock = { wall },
            apiLevel = 36,
            readBuildInfoMainProcess = { "com.example.shop" },
            readApi28ProcessName = { "com.example.shop" },
            tableBits = 6,
            ringCapacity = 64,
            composeStatsMaxEntries = 2,
            calibrator = { CalibrationResult(coarseNsPerCall = 4.5, nanoNsPerCall = 25.0) },
            runSenderThread = false,
            isMainThread = { true },
        )
        recorder.labelResolver = MethodLabelResolver { id ->
            if (id == 42) ResolvedMethod("com.example.shop.Repo.load()V", "com.example.shop") else null
        }
        recorder.confirmMainProcess()
        val link = FakeLink()
        recorder.attach(link)
        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        recorder.pumpOnce()
        link.v16Lines.clear()

        ComposeTracerSupport.install(
            appPackage = "com.example.shop",
            recorder = recorder,
            libraryForClass = { null },
            isLibraryLookupAvailable = { true },
        )

        recorder.onScreenTransition(wall, ScreenRef("catalog", "a.A", ScreenKind.ACTIVITY), visit = 1, monoNs = mono)
        // Method probe call: 3 ms
        recorder.methodTable()!!.record(42, 3_000_000L)
        // 3 distinct composables against maxEntries = 2 -> 3rd flags truncated without inflating method-probe untracked
        traceEventStart(1, 0, -1, "com.example.shop.First (Shop.kt:1)")
        mono += 5_000_000L
        traceEventEnd()
        traceEventStart(2, 0, -1, "com.example.shop.Second (Shop.kt:2)")
        mono += 1_000_000L
        traceEventEnd()
        traceEventStart(3, 0, -1, "com.example.shop.Third (Shop.kt:3)")
        mono += 4_000_000L
        traceEventEnd()

        recorder.onScreenTransition(wall + 20L, ScreenRef("detail", "a.B", ScreenKind.ACTIVITY), visit = 2, monoNs = mono + 1_000_000L)
        recorder.pumpOnce()

        val stats = link.v16Lines
            .map { TestJson.parse(it) as Map<*, *> }
            .first { it["type"] == "methodStats" }
        assertEquals(true, stats["truncated"])
        assertEquals(1.0, stats["calls"])
        assertNull("Compose overflow must not be counted in method-probe untracked", stats["untracked"])
        @Suppress("UNCHECKED_CAST")
        val rows = stats["rows"] as List<Map<*, *>>
        // Ordered by descending totalNs: First (5 ms), Repo.load (3 ms), Second (1 ms)
        assertEquals(
            listOf(
                "com.example.shop.First (Shop.kt:1)",
                "com.example.shop.Repo.load()V",
                "com.example.shop.Second (Shop.kt:2)",
            ),
            rows.map { it["method"] },
        )
    }

    @Test(timeout = 10_000)
    fun concurrentShutdownAndMarkIneligibleNeverLeaveLeakedComposeStatsTable() {
        // R2-6 regression: racing recordComposeAggregate against shutdown() or markIneligible() must never
        // publish a ComposeStatsTable after the recorder has turned off.
        for (round in 0 until 40) {
            val recorder = TimelineRecorder(
                apiLevel = 36,
                readBuildInfoMainProcess = { "com.example.shop" },
                readApi28ProcessName = { "com.example.shop" },
                tableBits = 6,
                ringCapacity = 16,
                runSenderThread = false,
                isMainThread = { true },
            )
            recorder.confirmMainProcess()

            val start = CountDownLatch(1)
            val done = CountDownLatch(1)
            val writer = Thread {
                start.await()
                for (i in 0 until 200) {
                    recorder.recordComposeAggregate("K$i", "com.example.K$i (S.kt:$i)", "com.example", 1_000L)
                }
                done.countDown()
            }
            writer.start()
            start.countDown()
            if (round % 2 == 0) {
                recorder.shutdown()
            } else {
                recorder.markIneligible()
            }
            assertTrue(done.await(5, TimeUnit.SECONDS))
            assertNull("composeStatsTable must be null after shutdown/markIneligible (round $round)", recorder.composeStatsTable())
        }
    }
}
