package spike.probe;

import android.os.Looper;
import android.os.Process;
import android.os.SystemClock;
import java.io.File;
import java.io.FileWriter;
import java.io.IOException;

/**
 * Round-2 recorder, shaped like the one the ADR proposes:
 * - enter reads a coarse monotonic clock (a volatile field a ticker thread advances from nanoTime every ~1 ms);
 * - exit does one volatile flag read, one clock read, an exact open-addressing lookup by the full 32-bit method id,
 *   and racy global count/total/max updates; no Thread.currentThread() on that path;
 * - only a call at or above the threshold (a span) reads the current thread, under a lock.
 */
public final class Probe {
    public static volatile boolean on;
    public static volatile long now;
    public static final long TICK_NS = 1_000_000L;
    public static final long THRESHOLD_NS = 2_000_000L;

    static final int BITS = 18;
    static final int SIZE = 1 << BITS;
    static final int MASK = SIZE - 1;
    static final int[] keys = new int[SIZE];
    static final long[] count = new long[SIZE];
    static final long[] total = new long[SIZE];
    static final long[] max = new long[SIZE];
    static int used;

    static final int RING = 8192;
    static final int[] spanId = new int[RING];
    static final long[] spanStart = new long[RING];
    static final long[] spanDur = new long[RING];
    static final boolean[] spanMain = new boolean[RING];
    static int spanPos;
    static long spanTotal;
    static final Thread MAIN = Looper.getMainLooper().getThread();

    // Ticker bookkeeping (read by the bench).
    public static volatile long ticks;
    public static volatile long tickerCpuNs;

    static {
        boolean enabled = false;
        try {
            enabled = Class.forName("spike.app.BuildConfig").getField("PROBE_ON").getBoolean(null);
        } catch (Throwable ignored) {
        }
        if (enabled) start();
    }

    private Probe() {}

    public static synchronized void start() {
        if (on) return;
        now = System.nanoTime();
        on = true;
        Thread t = new Thread(Probe::tick, "lionscope-clock");
        t.setDaemon(true);
        t.start();
    }

    public static void stop() { on = false; }

    private static void tick() {
        Process.setThreadPriority(Process.THREAD_PRIORITY_DISPLAY);
        long cpu0 = SystemClock.currentThreadTimeMillis();
        while (on) {
            now = System.nanoTime();
            ticks++;
            if ((ticks & 1023) == 0) tickerCpuNs = (SystemClock.currentThreadTimeMillis() - cpu0) * 1_000_000L;
            try { Thread.sleep(1); } catch (InterruptedException e) { return; }
        }
    }

    /** Method entry. */
    public static long i() { return now; }

    /** Method exit. */
    public static void o(long start, int id) {
        if (!on) return;
        long d = now - start;
        int s = slot(id);
        count[s]++;
        total[s] += d;
        if (d > max[s]) max[s] = d;
        if (d >= THRESHOLD_NS) span(id, start, d);
    }

    static int slot(int id) {
        int h = (id * 0x9E3779B9) >>> (32 - BITS);
        while (true) {
            int k = keys[h];
            if (k == id) return h;
            if (k == 0) return insert(id);
            h = (h + 1) & MASK;
        }
    }

    private static synchronized int insert(int id) {
        int h = (id * 0x9E3779B9) >>> (32 - BITS);
        while (true) {
            int k = keys[h];
            if (k == id) return h;
            if (k == 0) {
                keys[h] = id;
                used++;
                return h;
            }
            h = (h + 1) & MASK;
        }
    }

    private static synchronized void span(int id, long start, long d) {
        int p = spanPos;
        spanId[p] = id; spanStart[p] = start; spanDur[p] = d; spanMain[p] = Thread.currentThread() == MAIN;
        spanPos = (p + 1) & (RING - 1);
        spanTotal++;
    }

    // ---- bench-only variants (same table) ----

    /** Exit with a main-thread split (what per-thread aggregates would need). */
    public static void oMain(long start, int id) {
        if (!on) return;
        long d = now - start;
        int s = slot(id);
        if (Thread.currentThread() == MAIN) { count[s]++; total[s] += d; } else { max[s]++; }
    }

    // Main-thread shadow stack for self time: frames hold the child time accumulated so far.
    static final long[] childNs = new long[4096];
    static int depth;
    static final long[] selfNs = new long[SIZE];

    public static long iSelf() {
        if (Thread.currentThread() == MAIN && depth < childNs.length) childNs[depth++] = 0;
        return now;
    }

    public static void oSelf(long start, int id) {
        if (!on) return;
        long d = now - start;
        int s = slot(id);
        count[s]++; total[s] += d;
        if (Thread.currentThread() == MAIN && depth > 0) {
            long child = childNs[--depth];
            selfNs[s] += d - child;
            if (depth > 0) childNs[depth - 1] += d;
        }
    }

    /** The round-1 clock: two nanoTime reads, same exact table. */
    public static long iNano() { return System.nanoTime(); }

    public static void oNano(long start, int id) {
        if (!on) return;
        long d = System.nanoTime() - start;
        int s = slot(id);
        count[s]++; total[s] += d;
        if (d > max[s]) max[s] = d;
    }

    /** Writes every non-empty slot as "id count totalNs maxNs" plus span totals. */
    public static synchronized String dump(File dir, String name) throws IOException {
        File f = new File(dir, name);
        long calls = 0, methods = 0, mainSpans = 0;
        long n = Math.min(spanTotal, RING);
        for (int k = 0; k < n; k++) if (spanMain[k]) mainSpans++;
        try (FileWriter w = new FileWriter(f)) {
            for (int s = 0; s < SIZE; s++) {
                if (keys[s] == 0 || count[s] == 0) continue;
                methods++; calls += count[s];
                w.write(keys[s] + "\t" + count[s] + "\t" + total[s] + "\t" + max[s] + "\n");
            }
            w.write("#spans\t" + spanTotal + "\t" + mainSpans + "\n");
        }
        return "methods=" + methods + " calls=" + calls + " slotsUsed=" + used + " spans=" + spanTotal + " mainSpansInRing=" + mainSpans;
    }

    public static synchronized void reset() {
        java.util.Arrays.fill(count, 0); java.util.Arrays.fill(total, 0); java.util.Arrays.fill(max, 0);
        java.util.Arrays.fill(selfNs, 0);
        spanPos = 0; spanTotal = 0; depth = 0;
    }
}
