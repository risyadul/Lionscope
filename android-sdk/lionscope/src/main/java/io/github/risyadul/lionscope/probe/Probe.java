package io.github.risyadul.lionscope.probe;

import android.os.Process;
import android.os.SystemClock;

/**
 * Static, allocation-free, lock-free runtime ABI called by build-time method probes (ADR 0005).
 *
 * <p>Provides two clock pairs:
 * <ul>
 *   <li>{@link #i()} / {@link #o(long, int)}: precise {@link System#nanoTime()} path (default 2 ms span threshold).</li>
 *   <li>{@link #ci()} / {@link #co(long, int)}: coarse-clock path (default 16 ms span threshold), whose daemon ticker
 *       starts lazily on the first {@link #ci()} while recording is on and seeds {@code coarseNow} synchronously from
 *       {@link System#nanoTime()} before returning.</li>
 * </ul>
 *
 * <p>When recording is off, both {@link #i()} and {@link #ci()} return {@link #OFF}. If a method enters while the
 * recorder is off and exits after recording turns on, {@link #o(long, int)} and {@link #co(long, int)} see
 * {@link #OFF} and discard the measurement so off-period time is never misreported as method duration.
 */
public final class Probe {

    /** Sentinel returned on entry when recording is off; exit discards spans carrying this start value. */
    public static final long OFF = Long.MIN_VALUE;

    static final int STATE_UNINITIALIZED = 0;
    static final int STATE_OFF = 1;
    static final int STATE_ON = 2;

    /**
     * Recorder state read on the probe fast path:
     * <ul>
     *   <li>{@link #STATE_UNINITIALIZED}: neither {@code LionscopeInitializer} nor the first probe call has
     *       evaluated eligibility yet; the first {@link #i()} or {@link #ci()} triggers one-time bootstrap outside
     *       {@code Probe.<clinit>} so class initialization stays trivial and deadlock-free.</li>
     *   <li>{@link #STATE_OFF}: recorder is off (one volatile read returns {@link #OFF}).</li>
     *   <li>{@link #STATE_ON}: recorder is active (startup buffering or verified Protocol 16 session).</li>
     * </ul>
     */
    static volatile int state = STATE_UNINITIALIZED;
    static volatile long coarseNow = OFF;
    static volatile MethodTable activeTable;
    static volatile MethodSpanSink activeRing;
    static volatile long appThresholdNs = RecorderConfig.DEFAULT_APP_THRESHOLD_NS;
    static volatile long deepThresholdNs = RecorderConfig.DEFAULT_DEEP_THRESHOLD_NS;
    static volatile boolean coarseClockUsed;
    static volatile boolean coarseTickerFailed;

    // Ticker telemetry read by the on-device clock-lag test.
    static volatile long coarseTicks;
    static volatile long coarseTickerCpuNs;

    private static final Object CLOCK_LOCK = new Object();
    private static long lastAppliedEpoch = Long.MIN_VALUE;
    private static CoarseTicker activeTicker;

    /** Test seam for injecting ticker thread startup failures (e.g., pthread_create OOM). */
    interface TickerStarter {
        void start(Thread thread);
    }

    static volatile TickerStarter tickerStarter = Thread::start;

    private Probe() {}

    static boolean isOn() {
        return state == STATE_ON;
    }

    /** Precise-clock ({@link System#nanoTime()}) method entry. */
    public static long i() {
        int s = state;
        if (s != STATE_ON) {
            if (s != STATE_UNINITIALIZED) {
                return OFF;
            }
            bootstrapOnce();
            if (state != STATE_ON) {
                return OFF;
            }
        }
        long t = System.nanoTime();
        return t == OFF ? OFF + 1L : t;
    }

    /** Precise-clock method exit for 32-bit method {@code id}. */
    public static void o(long start, int id) {
        if (state != STATE_ON || start == OFF) {
            return;
        }
        long end = System.nanoTime();
        MethodTable table = activeTable;
        if (table == null) {
            return;
        }
        long dur = end - start;
        if (dur < 0L) {
            dur = 0L;
        }
        table.record(id, dur);
        if (dur >= appThresholdNs) {
            recordMethodSpan(id, start, dur);
        }
    }

    /**
     * Coarse-clock method entry. Lazily starts the daemon coarse ticker on the first call while recording is on,
     * seeding the clock synchronously from {@link System#nanoTime()} before returning.
     */
    public static long ci() {
        int s = state;
        if (s != STATE_ON) {
            if (s != STATE_UNINITIALIZED) {
                return OFF;
            }
            bootstrapOnce();
            if (state != STATE_ON) {
                return OFF;
            }
        }
        long t = coarseNow;
        if (t == OFF) {
            return ensureCoarseClockStarted();
        }
        return t;
    }

    /** Coarse-clock method exit for 32-bit method {@code id}. */
    public static void co(long start, int id) {
        if (state != STATE_ON || start == OFF) {
            return;
        }
        long end = coarseNow;
        if (end == OFF) {
            return;
        }
        MethodTable table = activeTable;
        if (table == null) {
            return;
        }
        long dur = end - start;
        if (dur < 0L) {
            dur = 0L;
        }
        table.record(id, dur);
        if (dur >= deepThresholdNs) {
            recordMethodSpan(id, start, dur);
        }
    }

    private static void bootstrapOnce() {
        try {
            TimelineRecorder.bootstrapStatic();
        } catch (Throwable t) {
            if (isFatalJvmError(t)) {
                throw (OutOfMemoryError) t;
            }
            // Never let bootstrap break host app execution; move out of UNINITIALIZED to avoid retry loops.
            synchronized (CLOCK_LOCK) {
                if (state == STATE_UNINITIALIZED) {
                    state = STATE_OFF;
                }
            }
        }
    }

    private static void recordMethodSpan(int methodId, long startNs, long durNs) {
        MethodSpanSink ring = activeRing;
        if (ring != null) {
            ring.recordMethodSpan(methodId, startNs, durNs);
        }
    }

    static long safeNanoTime() {
        long t = System.nanoTime();
        return t == OFF ? OFF + 1L : t;
    }

    /**
     * Applies a recorder state transition produced by {@link TimelineRecorder} outside its {@code stateLock}.
     * Transitions carry a monotonic {@code epoch} so concurrent callers can never apply an older state after a newer
     * one. When {@code keepRunningIfAlreadyOn} is true and the same table/ring are already active, the running coarse
     * ticker is preserved seamlessly (e.g., startup buffering transitioning into a live session).
     */
    static void applyRecorderState(
            long epoch,
            boolean enable,
            MethodTable table,
            MethodSpanSink ring,
            boolean releaseBuffers,
            boolean keepRunningIfAlreadyOn) {
        synchronized (CLOCK_LOCK) {
            if (epoch < lastAppliedEpoch) {
                return;
            }
            lastAppliedEpoch = epoch;
            if (enable) {
                if (keepRunningIfAlreadyOn && state == STATE_ON && activeTable == table && activeRing == ring) {
                    return;
                }
                stopCoarseTickerLocked();
                activeTable = table;
                activeRing = ring;
                coarseNow = OFF;
                coarseClockUsed = false;
                coarseTickerFailed = false;
                state = STATE_ON;
            } else {
                state = STATE_OFF;
                stopCoarseTickerLocked();
                coarseNow = OFF;
                coarseTickerFailed = false;
                if (releaseBuffers) {
                    activeTable = null;
                    activeRing = null;
                }
            }
        }
    }

    static void startRecording(MethodTable table, MethodSpanSink ring) {
        synchronized (CLOCK_LOCK) {
            stopCoarseTickerLocked();
            activeTable = table;
            activeRing = ring;
            coarseNow = OFF;
            coarseClockUsed = false;
            coarseTickerFailed = false;
            state = STATE_ON;
        }
    }

    static void stopRecording(boolean releaseBuffers) {
        synchronized (CLOCK_LOCK) {
            state = STATE_OFF;
            stopCoarseTickerLocked();
            coarseNow = OFF;
            coarseTickerFailed = false;
            if (releaseBuffers) {
                activeTable = null;
                activeRing = null;
            }
        }
    }

    static void resetForTest() {
        synchronized (CLOCK_LOCK) {
            state = STATE_OFF;
            stopCoarseTickerLocked();
            coarseNow = OFF;
            coarseClockUsed = false;
            coarseTickerFailed = false;
            activeTable = null;
            activeRing = null;
            lastAppliedEpoch = Long.MIN_VALUE;
            tickerStarter = Thread::start;
        }
    }

    static void setThresholdsNs(long appNs, long deepNs) {
        appThresholdNs = Math.max(0L, appNs);
        deepThresholdNs = Math.max(0L, deepNs);
    }

    static boolean isCoarseTickerRunning() {
        synchronized (CLOCK_LOCK) {
            return activeTicker != null && activeTicker.running;
        }
    }

    static void setCoarseNowForTest(long nanoTime) {
        synchronized (CLOCK_LOCK) {
            coarseNow = nanoTime;
        }
    }

    private static long ensureCoarseClockStarted() {
        if (coarseTickerFailed) {
            return OFF;
        }
        synchronized (CLOCK_LOCK) {
            if (state != STATE_ON || coarseTickerFailed) {
                return OFF;
            }
            long cur = coarseNow;
            if (cur != OFF) {
                return cur;
            }
            long seed = safeNanoTime();
            coarseNow = seed;
            coarseClockUsed = true;
            CoarseTicker ticker = new CoarseTicker();
            activeTicker = ticker;
            try {
                tickerStarter.start(ticker.thread);
            } catch (Throwable t) {
                if (isFatalJvmError(t)) {
                    throw (OutOfMemoryError) t;
                }
                // Thread creation failed (e.g., pthread_create OOM): reset coarseNow to OFF so co() discards
                // measurements instead of recording 0 ns forever against a frozen seed, and do not retry-storm.
                ticker.running = false;
                activeTicker = null;
                coarseNow = OFF;
                coarseClockUsed = false;
                coarseTickerFailed = true;
                return OFF;
            }
            return seed;
        }
    }

    private static void stopCoarseTickerLocked() {
        CoarseTicker ticker = activeTicker;
        if (ticker != null) {
            ticker.running = false;
            activeTicker = null;
            ticker.thread.interrupt();
        }
    }

    private static void publishCoarseNow(CoarseTicker ticker, long now) {
        synchronized (CLOCK_LOCK) {
            if (activeTicker == ticker && state == STATE_ON) {
                coarseNow = now;
            }
        }
    }

    private static boolean isFatalJvmError(Throwable t) {
        if (!(t instanceof OutOfMemoryError)) {
            return false;
        }
        String msg = t.getMessage();
        return msg == null || !msg.contains("pthread_create");
    }

    private static long currentThreadCpuMs() {
        try {
            return SystemClock.currentThreadTimeMillis();
        } catch (Throwable ignored) {
            return 0L;
        }
    }

    private static final class CoarseTicker implements Runnable {
        volatile boolean running = true;
        final Thread thread;

        CoarseTicker() {
            this.thread = new Thread(this, "lionscope-clock");
            this.thread.setDaemon(true);
        }

        @Override
        public void run() {
            try {
                Process.setThreadPriority(Process.THREAD_PRIORITY_DISPLAY);
            } catch (Throwable ignored) {
                // Non-Android JVM test environment or restricted priority change.
            }
            long cpu0 = currentThreadCpuMs();
            while (running && state == STATE_ON) {
                publishCoarseNow(this, safeNanoTime());
                long ticks = ++coarseTicks;
                if ((ticks & 63L) == 0L) {
                    long cpu = currentThreadCpuMs() - cpu0;
                    if (cpu >= 0L) {
                        coarseTickerCpuNs = cpu * 1_000_000L;
                    }
                }
                try {
                    Thread.sleep(1L);
                } catch (InterruptedException e) {
                    return;
                }
            }
        }
    }
}
