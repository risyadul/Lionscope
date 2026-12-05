package io.github.risyadul.lionscope.probe

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CyclicBarrier
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

class MethodTableTest {

    @Test
    fun concurrentFirstTouchAssignsExactlyOneSlotPerMethod() {
        val table = MethodTable(10) // 1024 slots, max 768
        val threadCount = 8
        val methodCount = 200
        val pool = Executors.newFixedThreadPool(threadCount)
        try {
            val barrier = CyclicBarrier(threadCount)
            val assignedSlots = Array(threadCount) { IntArray(methodCount) }
            val futures = (0 until threadCount).map { t ->
                pool.submit {
                    barrier.await(5, TimeUnit.SECONDS)
                    for (m in 0 until methodCount) {
                        val methodId = (m + 1) * 31_337
                        table.record(methodId, (t + 1) * 1_000L)
                        assignedSlots[t][m] = table.slot(methodId)
                    }
                }
            }
            for (f in futures) f.get(10, TimeUnit.SECONDS)

            assertEquals(methodCount, table.usedSlotCount())
            for (m in 0 until methodCount) {
                val expected = assignedSlots[0][m]
                assertTrue("slot must be valid for method $m", expected >= 0)
                for (t in 1 until threadCount) {
                    assertEquals("all threads must observe the same slot for method $m", expected, assignedSlots[t][m])
                }
            }
            // No duplicate keys in usedSlots.
            val seenKeys = HashSet<Int>()
            for (i in 0 until table.usedSlotCount()) {
                val slot = table.usedSlots[i]
                assertTrue("duplicate key in table", seenKeys.add(table.keys[slot]))
            }
            assertEquals(methodCount, seenKeys.size)
        } finally {
            pool.shutdownNow()
        }
    }

    @Test
    fun stopsInsertingAtSeventyFivePercentLoadAndCountsUntracked() {
        val table = MethodTable(4) // 16 slots -> 75% load = 12 slots
        assertEquals(16, table.size)
        assertEquals(12, table.maxUsed)

        for (id in 1..12) {
            table.record(id, 100L * id)
        }
        assertEquals(12, table.usedSlotCount())
        assertTrue(table.isFull())

        // Existing methods keep recording into their assigned slots.
        table.record(1, 250L)

        // New methods beyond 75% load do not insert; they increment untracked.
        table.record(100, 500L)
        table.record(101, 600L)
        table.record(102, 700L)
        assertEquals(12, table.usedSlotCount())

        val snapshotter = MethodTable.Snapshotter(table)
        val snap = snapshotter.snapshotDiff(200)
        assertTrue(snap.truncated)
        assertEquals(3L, snap.untrackedCalls)
        assertEquals(16L, snap.totalCalls) // 12 + 1 existing + 3 untracked
        assertEquals(12, snap.rows.size)
        // Highest totalNs first (id = 12 has 1200ns).
        assertEquals(12, snap.rows[0].methodId)
        assertEquals(1_200L, snap.rows[0].totalNs)
        val row1 = snap.rows.single { it.methodId == 1 }
        assertEquals(2L, row1.count)
        assertEquals(350L, row1.totalNs)
        assertEquals(250L, row1.maxNs)
    }

    @Test
    fun perVisitSnapshotDiffsAcrossBoundariesAndResetsMaxWithoutResettingTotals() {
        val table = MethodTable(6)
        val snapshotter = MethodTable.Snapshotter(table)

        // Visit 1
        table.record(10, 500L)
        table.record(10, 2_000L)
        table.record(20, 4_000L)

        val visit1 = snapshotter.snapshotDiff(200)
        assertFalse(visit1.truncated)
        assertEquals(3L, visit1.totalCalls)
        assertEquals(0L, visit1.untrackedCalls)
        assertEquals(listOf(20, 10), visit1.rows.map { it.methodId })
        assertEquals(1L, visit1.rows[0].count)
        assertEquals(4_000L, visit1.rows[0].totalNs)
        assertEquals(4_000L, visit1.rows[0].maxNs)
        assertEquals(2L, visit1.rows[1].count)
        assertEquals(2_500L, visit1.rows[1].totalNs)
        assertEquals(2_000L, visit1.rows[1].maxNs)

        // Live table counters were never reset.
        val slot10 = table.slot(10)
        assertEquals(2L, table.counts[slot10])
        assertEquals(2_500L, table.totals[slot10])
        assertEquals(0L, table.maxes[slot10]) // Max was reset at boundary.

        // Visit 2: method 10 runs once with smaller duration; method 20 does not run.
        table.record(10, 300L)
        val visit2 = snapshotter.snapshotDiff(200)
        assertEquals(1L, visit2.totalCalls)
        assertEquals(1, visit2.rows.size)
        assertEquals(10, visit2.rows[0].methodId)
        assertEquals(1L, visit2.rows[0].count)
        assertEquals(300L, visit2.rows[0].totalNs)
        assertEquals(300L, visit2.rows[0].maxNs)

        // Background idle work excluded after advanceBaseline().
        table.record(20, 9_000L)
        snapshotter.advanceBaseline()
        val visit3 = snapshotter.snapshotDiff(200)
        assertEquals(0L, visit3.totalCalls)
        assertTrue(visit3.rows.isEmpty())
    }

    @Test
    fun topRowsCapMarksTruncatedAndKeepsZeroMethodIdDistinctFromOne() {
        val table = MethodTable(6)
        table.record(0, 1_500L)
        table.record(1, 2_500L)
        table.record(2, 5_000L)
        table.record(3, 3_000L)

        val snapshotter = MethodTable.Snapshotter(table)
        val snap = snapshotter.snapshotDiff(2)
        assertTrue(snap.truncated)
        assertEquals(2, snap.rows.size)
        assertEquals(listOf(2, 3), snap.rows.map { it.methodId })
        assertEquals(4L, snap.totalCalls)

        // Recording again for id 0 and id 1 produces two distinct rows, never merged.
        table.record(0, 4_000L)
        table.record(1, 1_000L)
        val distinctSnap = snapshotter.snapshotDiff(10)
        assertFalse(distinctSnap.truncated)
        assertEquals(listOf(0, 1), distinctSnap.rows.map { it.methodId })
        assertEquals(4_000L, distinctSnap.rows[0].totalNs)
        assertEquals(1_000L, distinctSnap.rows[1].totalNs)

        val resolved = TimelineRecorder.resolveMethodStatsRows(distinctSnap, null)
        assertEquals(listOf("#0", "#1"), resolved.map { it.method })
    }
}
