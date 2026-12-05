package io.github.risyadul.lionscope.probe

import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class ProbeTest {

    @Before
    fun setUp() {
        Probe.resetForTest()
        RecorderConfig.resetDefaults()
    }

    @After
    fun tearDown() {
        Probe.resetForTest()
        RecorderConfig.resetDefaults()
    }

    @Test
    fun returnsOffSentinelWhileRecorderIsOff() {
        assertEquals(Long.MIN_VALUE, Probe.OFF)
        assertEquals(Probe.OFF, Probe.i())
        assertEquals(Probe.OFF, Probe.ci())
        Probe.o(Probe.OFF, 101)
        Probe.co(Probe.OFF, 102)
        assertFalse(Probe.isCoarseTickerRunning())
    }

    @Test
    fun methodEnteredWhileOffAndExitedAfterSessionStartsIsDiscarded() {
        // Regression test for #69/#76 review note: a deep-scope or app method that enters while the recorder is off
        // receives Probe.OFF and must be discarded when it exits after recording turns on.
        val nanoStartWhileOff = Probe.i()
        val coarseStartWhileOff = Probe.ci()
        assertEquals(Probe.OFF, nanoStartWhileOff)
        assertEquals(Probe.OFF, coarseStartWhileOff)

        val table = MethodTable(6)
        val ring = SpanRing(capacity = 16)
        Probe.startRecording(table, ring)

        // Seed coarse clock as if a session ran for a long time.
        val seeded = Probe.ci()
        assertTrue(seeded != Probe.OFF)
        Probe.setCoarseNowForTest(seeded + 60_000_000_000L) // +60 s

        Probe.o(nanoStartWhileOff, 42)
        Probe.co(coarseStartWhileOff, 43)

        assertEquals(0, table.usedSlotCount())
        assertEquals(0, ring.size())
    }

    @Test
    fun coarseTickerStartsLazilyAndSeedsSynchronouslyOnFreshAndRestartedSessions() {
        val table = MethodTable(6)
        val ring = SpanRing(capacity = 16)

        Probe.startRecording(table, ring)
        assertFalse("ticker must stay off until first ci()", Probe.isCoarseTickerRunning())
        assertEquals(Probe.OFF, Probe.coarseNow)

        // First ci() seeds coarseNow synchronously from nanoTime() before returning.
        val before1 = System.nanoTime()
        val firstStart = Probe.ci()
        val after1 = System.nanoTime()
        assertTrue("first ci() must not return OFF", firstStart != Probe.OFF)
        assertTrue("first ci() must not return 0", firstStart > 0L)
        assertTrue("first ci() must be seeded from current nanoTime()", firstStart in before1..after1)
        assertTrue("ticker should start lazily on first ci()", Probe.isCoarseTickerRunning())

        // Stop recording: ticker stops and coarseNow resets to OFF.
        Probe.stopRecording(false)
        assertFalse(Probe.isCoarseTickerRunning())
        assertEquals(Probe.OFF, Probe.coarseNow)
        assertEquals(Probe.OFF, Probe.ci())

        // Restart recording: ticker stays lazy again and re-seeds synchronously on the next ci().
        Probe.startRecording(table, ring)
        assertFalse(Probe.isCoarseTickerRunning())
        assertEquals(Probe.OFF, Probe.coarseNow)

        val before2 = System.nanoTime()
        val secondStart = Probe.ci()
        val after2 = System.nanoTime()
        assertTrue(secondStart != Probe.OFF)
        assertTrue("restarted ci() must never yield a stale timestamp", secondStart in before2..after2)
        assertTrue(secondStart >= firstStart)
        assertTrue(Probe.isCoarseTickerRunning())
    }

    @Test
    fun enforcesAppAndDeepThresholdsAndClampsNegativeDurations() {
        val table = MethodTable(6)
        val ring = SpanRing(capacity = 16, isMainThread = { true })
        Probe.startRecording(table, ring)

        // Precise path (default 2 ms): below threshold aggregates only; >= 2 ms emits a span.
        val now = System.nanoTime()
        Probe.o(now, 1001) // ~0 ms -> aggregate only
        assertEquals(1, table.usedSlotCount())
        assertEquals(0, ring.size())

        Probe.o(now - 3_000_000L, 1001) // >= 3 ms -> aggregate + span
        assertEquals(1, ring.size())

        // Negative duration (future start) clamps to 0 without emitting a span.
        Probe.o(now + 10_000_000_000L, 1002)
        val slot1002 = table.slot(1002)
        assertEquals(1L, table.counts[slot1002])
        assertEquals(0L, table.totals[slot1002])
        assertEquals(1, ring.size())

        // Coarse path (default 16 ms): 10 ms below threshold, 20 ms emits a span.
        val coarseStart = Probe.ci()
        Probe.setCoarseNowForTest(coarseStart + 10_000_000L)
        Probe.co(coarseStart, 2001)
        assertEquals(1, ring.size())

        Probe.setCoarseNowForTest(coarseStart + 20_000_000L)
        Probe.co(coarseStart, 2001)
        assertEquals(2, ring.size())

        // Single-point threshold reconfiguration updates Probe immediately.
        RecorderConfig.configureThresholds(appThresholdMs = 50L, deepThresholdMs = 5L, semanticThresholdMs = 2L)
        Probe.o(System.nanoTime() - 10_000_000L, 1003) // 10 ms < 50 ms -> no span
        assertEquals(2, ring.size())
        Probe.setCoarseNowForTest(coarseStart + 6_000_000L)
        Probe.co(coarseStart, 2002) // 6 ms >= 5 ms -> emits span
        assertEquals(3, ring.size())
    }

    @Test
    fun failedCoarseTickerStartResetsClockToOffInsteadOfFreezingAtSeed() {
        val table = MethodTable(6)
        val ring = SpanRing(capacity = 16, isMainThread = { true })
        var attempts = 0
        Probe.tickerStarter = Probe.TickerStarter {
            attempts++
            throw OutOfMemoryError("pthread_create (1040KB stack) failed: Try again")
        }
        Probe.startRecording(table, ring)

        val first = Probe.ci()
        assertEquals("failed ticker start must return OFF instead of a frozen seed", Probe.OFF, first)
        assertEquals(Probe.OFF, Probe.coarseNow)
        assertFalse(Probe.isCoarseTickerRunning())
        assertTrue(Probe.coarseTickerFailed)
        Probe.co(first, 777)
        assertEquals(0, table.usedSlotCount())
        assertEquals(0, ring.size())

        // Subsequent ci() calls do not retry-storm pthread_create under OOM.
        assertEquals(Probe.OFF, Probe.ci())
        assertEquals(1, attempts)

        // Next recording session recovers cleanly once threads can start again.
        Probe.tickerStarter = Probe.TickerStarter { it.start() }
        Probe.startRecording(table, ring)
        val recovered = Probe.ci()
        assertTrue(recovered != Probe.OFF)
        assertTrue(Probe.isCoarseTickerRunning())
    }
}
