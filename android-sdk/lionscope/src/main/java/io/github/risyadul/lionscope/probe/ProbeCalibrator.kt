package io.github.risyadul.lionscope.probe

import io.github.risyadul.lionscope.MAX_PROBE_NS_PER_CALL
import kotlin.math.roundToLong

/**
 * Warm-JIT calibration result for the session overhead note (ADR 0005).
 *
 * <p>Measured off the main thread at session start on an isolated scratch [MethodTable] so real app counts are never
 * polluted. Represents a warm-JIT lower bound ("at least").
 */
internal data class CalibrationResult(
    val coarseNsPerCall: Double,
    val nanoNsPerCall: Double,
) {
    /** Lower-bound ns/call matching which probe paths ran during the session. */
    fun effectiveNsPerCall(coarseClockUsed: Boolean): Double =
        if (coarseClockUsed) minOf(coarseNsPerCall, nanoNsPerCall) else nanoNsPerCall
}

/**
 * Times short probe loops on an isolated scratch [MethodTable] to produce `methodStats.probeNsPerCall`.
 */
internal object ProbeCalibrator {
    private const val SCRATCH_TABLE_BITS = 6 // 64 slots, tiny footprint
    private const val WARMUP_ITERATIONS = 10_000
    private const val MEASURE_ITERATIONS = 50_000
    private const val ROUNDS = 3
    private const val SYNTHETIC_METHOD_ID = 0x1A2B3C4D

    @Volatile
    private var sink: Long = 0L

    /** Runs calibration synchronously on the calling (background) thread. */
    fun calibrate(
        warmupIterations: Int = WARMUP_ITERATIONS,
        measureIterations: Int = MEASURE_ITERATIONS,
        rounds: Int = ROUNDS,
        nanoTime: () -> Long = System::nanoTime,
    ): CalibrationResult {
        val scratch = MethodTable(SCRATCH_TABLE_BITS)
        // Pre-insert the synthetic slot so we time steady-state probe pairs, not one-time table insertion.
        scratch.record(SYNTHETIC_METHOD_ID, 0L)

        // Warm up both paths.
        runCoarseLoop(scratch, warmupIterations)
        runNanoLoop(scratch, warmupIterations, nanoTime)

        var bestCoarseNs = Double.POSITIVE_INFINITY
        var bestNanoNs = Double.POSITIVE_INFINITY
        val iters = measureIterations.coerceAtLeast(1)

        for (r in 0 until rounds.coerceAtLeast(1)) {
            val c0 = nanoTime()
            runCoarseLoop(scratch, iters)
            val cElapsed = (nanoTime() - c0).coerceAtLeast(0L)
            val cPerCall = cElapsed.toDouble() / iters
            if (cPerCall < bestCoarseNs) bestCoarseNs = cPerCall

            val n0 = nanoTime()
            runNanoLoop(scratch, iters, nanoTime)
            val nElapsed = (nanoTime() - n0).coerceAtLeast(0L)
            val nPerCall = nElapsed.toDouble() / iters
            if (nPerCall < bestNanoNs) bestNanoNs = nPerCall
        }

        return CalibrationResult(
            coarseNsPerCall = roundAndClamp(bestCoarseNs),
            nanoNsPerCall = roundAndClamp(bestNanoNs),
        )
    }

    private fun runCoarseLoop(table: MethodTable, iterations: Int) {
        var acc = 0L
        for (i in 0 until iterations) {
            val start = Probe.coarseNow
            val end = Probe.coarseNow
            var dur = end - start
            if (dur < 0L) dur = 0L
            table.record(SYNTHETIC_METHOD_ID, dur)
            acc += dur
        }
        sink = acc
    }

    private fun runNanoLoop(table: MethodTable, iterations: Int, nanoTime: () -> Long) {
        var acc = 0L
        for (i in 0 until iterations) {
            val start = nanoTime()
            val end = nanoTime()
            var dur = end - start
            if (dur < 0L) dur = 0L
            table.record(SYNTHETIC_METHOD_ID, dur)
            acc += dur
        }
        sink = acc
    }

    private fun roundAndClamp(value: Double): Double {
        if (!value.isFinite() || value < 0.0) return 0.0
        val clamped = value.coerceIn(0.0, MAX_PROBE_NS_PER_CALL)
        return (clamped * 100.0).roundToLong() / 100.0
    }
}
