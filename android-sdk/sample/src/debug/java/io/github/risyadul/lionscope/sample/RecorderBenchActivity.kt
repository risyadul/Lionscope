package io.github.risyadul.lionscope.sample

import android.app.Activity
import android.os.Build
import android.os.Bundle
import android.os.Looper
import android.os.Trace
import android.util.Log
import io.github.risyadul.lionscope.probe.Probe
import java.lang.reflect.Constructor
import java.lang.reflect.Field
import java.lang.reflect.Method
import java.util.Locale
import java.util.concurrent.CountDownLatch
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Debug-only on-device microbenchmark and coarse-clock lag runner for the SDK recorder (#76, ADR 0005).
 *
 * Launch via adb:
 * ```sh
 * adb -s <serial> shell am start -n io.github.risyadul.lionscope.sample/.RecorderBenchActivity --es mode all
 * adb -s <serial> logcat -d -s LionscopeBench:*
 * ```
 * Supported `mode` extras: `bench`, `clock`, `all` (default).
 */
class RecorderBenchActivity : Activity() {

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (!running.compareAndSet(false, true)) {
            return
        }
        val mode = intent?.getStringExtra("mode") ?: "all"
        Thread({
            try {
                when (mode) {
                    "bench" -> runMicrobenchmark()
                    "clock" -> runClockLagTest()
                    else -> {
                        runMicrobenchmark()
                        runClockLagTest()
                    }
                }
                Log.i(TAG, "DONE mode=$mode sdk=${Build.VERSION.SDK_INT} model=${Build.MODEL}")
            } catch (t: Throwable) {
                Log.e(TAG, "FAIL mode=$mode error=$t", t)
            } finally {
                running.set(false)
                runOnUiThread { finish() }
            }
        }, "lionscope-bench").start()
    }

    private fun runMicrobenchmark() {
        val sdk = Build.VERSION.SDK_INT
        val probeAccess = ProbeReflection()

        // 1. Recorder-off path (must return Probe.OFF and skip nanoTime()).
        probeAccess.stopRecording()
        measure(sdk, "emptyLoop") { n ->
            var acc = 0L
            var i = 0
            while (i < n) {
                acc += i
                i++
            }
            sink = acc
        }
        measure(sdk, "nanoTime") { n ->
            var acc = 0L
            var i = 0
            while (i < n) {
                acc += System.nanoTime()
                i++
            }
            sink = acc
        }
        val mainThread = Looper.getMainLooper().thread
        measure(sdk, "currentThreadIsMain") { n ->
            var acc = 0L
            var i = 0
            while (i < n) {
                if (Thread.currentThread() === mainThread) acc++
                i++
            }
            sink = acc
        }
        if (sdk >= 29) {
            measure(sdk, "traceIsEnabled") { n ->
                var acc = 0L
                var i = 0
                while (i < n) {
                    if (Trace.isEnabled()) acc++
                    i++
                }
                sink = acc
            }
        }
        measure(sdk, "pairRecorderOffNano") { n ->
            var i = 0
            while (i < n) {
                val t = Probe.i()
                Probe.o(t, METHOD_ID_NANO)
                i++
            }
        }
        measure(sdk, "pairRecorderOffCoarse") { n ->
            var i = 0
            while (i < n) {
                val t = Probe.ci()
                Probe.co(t, METHOD_ID_COARSE)
                i++
            }
        }

        // Verify entered-while-off sentinel discards spans after recording turns on.
        val enteredOffCoarse = Probe.ci()
        val enteredOffNano = Probe.i()
        probeAccess.startFreshRecording()
        val seed = Probe.ci()
        val sentinelOk = enteredOffCoarse == Probe.OFF &&
            enteredOffNano == Probe.OFF &&
            seed != Probe.OFF &&
            seed > 0L
        Probe.o(enteredOffNano, METHOD_ID_OFF_CHECK)
        Probe.co(enteredOffCoarse, METHOD_ID_OFF_CHECK)
        Log.i(TAG, "CHECK sdk=$sdk enteredWhileOffSentinel=$sentinelOk")

        // Pre-warm both slots so steady-state hit latency is measured.
        Probe.o(Probe.i(), METHOD_ID_NANO)
        Probe.co(Probe.ci(), METHOD_ID_COARSE)

        measure(sdk, "pairNanoTime") { n ->
            var i = 0
            while (i < n) {
                val t = Probe.i()
                Probe.o(t, METHOD_ID_NANO)
                i++
            }
        }
        measure(sdk, "pairCoarse") { n ->
            var i = 0
            while (i < n) {
                val t = Probe.ci()
                Probe.co(t, METHOD_ID_COARSE)
                i++
            }
        }

        // Background-thread coarse pair (no Thread.currentThread on fast path).
        val bgLatch = CountDownLatch(1)
        Thread({
            try {
                measure(sdk, "pairCoarseBg") { n ->
                    var i = 0
                    while (i < n) {
                        val t = Probe.ci()
                        Probe.co(t, METHOD_ID_COARSE)
                        i++
                    }
                }
            } finally {
                bgLatch.countDown()
            }
        }, "lionscope-bench-bg").start()
        bgLatch.await()

        probeAccess.stopRecording()
    }

    private fun runClockLagTest() {
        val sdk = Build.VERSION.SDK_INT
        val probeAccess = ProbeReflection()
        probeAccess.stopRecording()
        probeAccess.startFreshRecording()

        // Trigger lazy start of the coarse ticker and verify synchronous nanoTime() seed.
        val t0 = System.nanoTime()
        val firstSeed = Probe.ci()
        val t1 = System.nanoTime()
        val seedOk = firstSeed != Probe.OFF && firstSeed in t0..t1
        Log.i(TAG, "CLOCK sdk=$sdk syncSeedOk=$seedOk")

        // Idle lag measurement (5 s).
        sampleClockLag(sdk, probeAccess, label = "idle", durationMs = 5_000L, loadThreads = 0)

        // Loaded lag measurement (5 s with 4 busy worker threads).
        sampleClockLag(sdk, probeAccess, label = "load4threads", durationMs = 5_000L, loadThreads = 4)

        probeAccess.stopRecording()
    }

    private fun sampleClockLag(
        sdk: Int,
        probeAccess: ProbeReflection,
        label: String,
        durationMs: Long,
        loadThreads: Int,
    ) {
        val stopLoad = AtomicBoolean(false)
        val workers = ArrayList<Thread>(loadThreads)
        for (w in 0 until loadThreads) {
            val worker = Thread({
                var x = 1L
                while (!stopLoad.get()) {
                    x = x * 6364136223846793005L + 1442695040888963407L
                }
                sink = x
            }, "lionscope-load-$w")
            worker.isDaemon = true
            worker.start()
            workers.add(worker)
        }

        try {
            // Brief settle for ticker and worker threads.
            Thread.sleep(100L)
            val ticksStart = probeAccess.coarseTicks()
            val cpuStartNs = probeAccess.coarseTickerCpuNs()
            val startNs = System.nanoTime()
            val endNs = startNs + durationMs * 1_000_000L
            val lagsUs = LongArray(MAX_LAG_SAMPLES)
            var count = 0
            val paceNs = (durationMs * 1_000_000L) / MAX_LAG_SAMPLES
            var nextSampleNs = startNs
            while (true) {
                val now = System.nanoTime()
                if (now >= endNs || count >= MAX_LAG_SAMPLES) break
                val coarse = probeAccess.coarseNow()
                if (coarse != Probe.OFF) {
                    val lag = ((now - coarse).coerceAtLeast(0L)) / 1_000L
                    lagsUs[count++] = lag
                }
                nextSampleNs += paceNs
                val waitNs = nextSampleNs - System.nanoTime()
                if (waitNs > 100_000L) {
                    java.util.concurrent.locks.LockSupport.parkNanos(waitNs)
                } else {
                    Thread.yield()
                }
            }
            val elapsedSec = ((System.nanoTime() - startNs).coerceAtLeast(1L)) / 1_000_000_000.0
            val ticksDelta = (probeAccess.coarseTicks() - ticksStart).coerceAtLeast(0L)
            val cpuDeltaMs = ((probeAccess.coarseTickerCpuNs() - cpuStartNs).coerceAtLeast(0L)) / 1_000_000L
            val cpuPct = (cpuDeltaMs.toDouble() / (elapsedSec * 1000.0)) * 100.0
            val ticksPerSec = (ticksDelta / elapsedSec).toLong()

            lagsUs.sort(0, count)
            val p50 = percentile(lagsUs, count, 0.50)
            val p99 = percentile(lagsUs, count, 0.99)
            val p999 = percentile(lagsUs, count, 0.999)
            val max = if (count > 0) lagsUs[count - 1] else 0L
            Log.i(
                TAG,
                String.format(
                    Locale.US,
                    "CLOCK sdk=%d %s elapsedMs=%d ticksPerSec=%d tickerCpuMs=%d tickerCpuPct=%.2f samples=%d lagUs p50=%d p99=%d p999=%d max=%d",
                    sdk,
                    label,
                    (elapsedSec * 1000.0).toLong(),
                    ticksPerSec,
                    cpuDeltaMs,
                    cpuPct,
                    count,
                    p50,
                    p99,
                    p999,
                    max,
                ),
            )
        } finally {
            stopLoad.set(true)
            for (w in workers) {
                w.join(1_000L)
            }
        }
    }

    private fun percentile(sorted: LongArray, count: Int, q: Double): Long {
        if (count <= 0) return 0L
        val idx = ((count - 1) * q).toInt().coerceIn(0, count - 1)
        return sorted[idx]
    }

    private fun measure(sdk: Int, name: String, body: (Int) -> Unit) {
        // Warm up JIT.
        body(WARMUP_ITERS)
        body(WARMUP_ITERS)
        var bestNsPerOp = Double.POSITIVE_INFINITY
        for (round in 0 until BENCH_ROUNDS) {
            val t0 = System.nanoTime()
            body(BENCH_ITERS)
            val elapsed = (System.nanoTime() - t0).coerceAtLeast(0L)
            val nsPerOp = elapsed.toDouble() / BENCH_ITERS
            if (nsPerOp < bestNsPerOp) bestNsPerOp = nsPerOp
        }
        Log.i(TAG, String.format(Locale.US, "BENCH sdk=%d %s ns/op=%.2f", sdk, name, bestNsPerOp))
    }

    /** Reflection helper into package-private Probe controls (debug sample only). */
    private class ProbeReflection {
        private val probeClass = Probe::class.java
        private val tableClass = Class.forName("io.github.risyadul.lionscope.probe.MethodTable")
        private val sinkClass = Class.forName("io.github.risyadul.lionscope.probe.MethodSpanSink")
        private val ringClass = Class.forName("io.github.risyadul.lionscope.probe.SpanRing")
        private val tableCtor: Constructor<*> = tableClass.getDeclaredConstructor().apply { isAccessible = true }
        private val startMethod: Method =
            probeClass.getDeclaredMethod("startRecording", tableClass, sinkClass).apply { isAccessible = true }
        private val stopMethod: Method =
            probeClass.getDeclaredMethod("stopRecording", Boolean::class.javaPrimitiveType).apply { isAccessible = true }
        private val coarseNowField: Field = probeClass.getDeclaredField("coarseNow").apply { isAccessible = true }
        private val coarseTicksField: Field = probeClass.getDeclaredField("coarseTicks").apply { isAccessible = true }
        private val coarseCpuField: Field = probeClass.getDeclaredField("coarseTickerCpuNs").apply { isAccessible = true }

        fun startFreshRecording() {
            val table = tableCtor.newInstance()
            val ringCtor = ringClass.declaredConstructors.first { it.parameterTypes.size == 5 }
                .apply { isAccessible = true }
            val ring = ringCtor.newInstance(
                8_192,
                { Looper.getMainLooper().thread === Thread.currentThread() },
                { android.os.Process.myTid() },
                { _: Long -> 0 },
                { false },
            )
            startMethod.invoke(null, table, ring)
        }

        fun stopRecording() {
            stopMethod.invoke(null, false)
        }

        fun coarseNow(): Long = coarseNowField.getLong(null)
        fun coarseTicks(): Long = coarseTicksField.getLong(null)
        fun coarseTickerCpuNs(): Long = coarseCpuField.getLong(null)
    }

    companion object {
        private const val TAG = "LionscopeBench"
        private const val WARMUP_ITERS = 200_000
        private const val BENCH_ITERS = 2_000_000
        private const val BENCH_ROUNDS = 5
        private const val MAX_LAG_SAMPLES = 20_000
        private const val METHOD_ID_NANO = 0x11223344
        private const val METHOD_ID_COARSE = 0x55667788
        private const val METHOD_ID_OFF_CHECK = 0x13572468

        private val running = AtomicBoolean(false)

        @Volatile
        private var sink: Long = 0L
    }
}
