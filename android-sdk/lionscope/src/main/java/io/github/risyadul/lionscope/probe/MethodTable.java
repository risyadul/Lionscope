package io.github.risyadul.lionscope.probe;

import java.util.Arrays;

/**
 * Lock-free open-addressing aggregate table keyed by full 32-bit method id (ADR 0005).
 *
 * <p>Default capacity is 65 536 slots ({@code 1 << 16}, ~1.8 MB allocated lazily when the recorder first turns on).
 * Lookups read {@link #keys} without locks; a first-touch miss acquires {@link #insertLock}, re-probes, and inserts
 * once per method per process while appending the slot index to {@link #usedSlots}. At 75 % load insertion stops:
 * further new methods count only into {@link #untracked} and snapshots report {@code truncated = true}.
 */
final class MethodTable {

    static final int DEFAULT_BITS = 16;
    static final int DEFAULT_SIZE = 1 << DEFAULT_BITS;
    static final int DEFAULT_MAX_USED = (DEFAULT_SIZE * 3) / 4;

    private static final int FIBONACCI_HASH = 0x9E3779B9;

    final int bits;
    final int size;
    final int mask;
    final int maxUsed;

    final int[] keys;
    final long[] counts;
    final long[] totals;
    final long[] maxes;
    final int[] usedSlots;

    private final Object insertLock = new Object();
    private int used;
    volatile int publishedUsed;
    volatile boolean full;
    long untracked;

    // Dedicated slot for method id 0 (since 0 is the empty sentinel in `keys`), so id 0 never merges with id 1.
    volatile boolean zeroUsed;
    long zeroCount;
    long zeroTotal;
    long zeroMax;

    MethodTable() {
        this(DEFAULT_BITS);
    }

    MethodTable(int bits) {
        if (bits < 2 || bits > 20) {
            throw new IllegalArgumentException("bits out of range: " + bits);
        }
        this.bits = bits;
        this.size = 1 << bits;
        this.mask = this.size - 1;
        this.maxUsed = Math.max(1, (this.size * 3) / 4);
        this.keys = new int[this.size];
        this.counts = new long[this.size];
        this.totals = new long[this.size];
        this.maxes = new long[this.size];
        this.usedSlots = new int[this.maxUsed];
    }

    /** Fast path: lock-free, allocation-free, no Thread.currentThread(). */
    void record(int id, long durNs) {
        if (id == 0) {
            if (!zeroUsed) {
                zeroUsed = true;
            }
            zeroCount++;
            zeroTotal += durNs;
            if (durNs > zeroMax) {
                zeroMax = durNs;
            }
            return;
        }
        int s = slot(id);
        if (s < 0) {
            untracked++;
            return;
        }
        counts[s]++;
        totals[s] += durNs;
        if (durNs > maxes[s]) {
            maxes[s] = durNs;
        }
    }

    int slot(int key) {
        int h = (key * FIBONACCI_HASH) >>> (32 - bits);
        int[] kArr = keys;
        int m = mask;
        while (true) {
            int k = kArr[h];
            if (k == key) {
                return h;
            }
            if (k == 0) {
                if (full) {
                    // Re-read after volatile load of `full` for ARM64 store-release / load-acquire ordering.
                    if (kArr[h] == key) {
                        return h;
                    }
                    return -1;
                }
                return insert(key);
            }
            h = (h + 1) & m;
        }
    }

    private int insert(int key) {
        synchronized (insertLock) {
            int h = (key * FIBONACCI_HASH) >>> (32 - bits);
            int[] kArr = keys;
            int m = mask;
            while (true) {
                int k = kArr[h];
                if (k == key) {
                    return h;
                }
                if (k == 0) {
                    if (used >= maxUsed) {
                        full = true;
                        return -1;
                    }
                    kArr[h] = key;
                    usedSlots[used] = h;
                    used++;
                    publishedUsed = used;
                    if (used >= maxUsed) {
                        full = true;
                    }
                    return h;
                }
                h = (h + 1) & m;
            }
        }
    }

    int usedSlotCount() {
        return publishedUsed;
    }

    boolean isFull() {
        return full;
    }

    /** One aggregated method entry returned by {@link Snapshotter#snapshotDiff(int)}. */
    static final class RawRow {
        final int methodId;
        final long count;
        final long totalNs;
        final long maxNs;

        RawRow(int methodId, long count, long totalNs, long maxNs) {
            this.methodId = methodId;
            this.count = count;
            this.totalNs = totalNs;
            this.maxNs = maxNs;
        }
    }

    /** Optional sender-thread callback receiving every active slot's per-visit delta. */
    @FunctionalInterface
    interface DeltaConsumer {
        void accept(int methodId, long deltaCount, long deltaTotalNs);
    }

    /** Per-visit aggregate diff produced on the sender thread. */
    static final class Snapshot {
        final RawRow[] rows;
        final long totalCalls;
        final long untrackedCalls;
        final boolean truncated;

        Snapshot(RawRow[] rows, long totalCalls, long untrackedCalls, boolean truncated) {
            this.rows = rows;
            this.totalCalls = totalCalls;
            this.untrackedCalls = untrackedCalls;
            this.truncated = truncated;
        }
    }

    /**
     * Sender-thread-only snapshotter holding the previous visit's count and total arrays (~1 MB for the default
     * 65 536-slot table). Probes never reset the live table; diffs are computed here off the main thread.
     */
    static final class Snapshotter {
        private final MethodTable table;
        private final long[] prevCounts;
        private final long[] prevTotals;
        private long prevUntracked;
        private long prevZeroCount;
        private long prevZeroTotal;

        Snapshotter(MethodTable table) {
            this.table = table;
            this.prevCounts = new long[table.size];
            this.prevTotals = new long[table.size];
        }

        /**
         * Walks only used slots, subtracts the previous snapshot's count and total, resets each slot's max to 0,
         * and returns up to {@code maxRows} rows ordered by descending {@code totalNs}.
         */
        Snapshot snapshotDiff(int maxRows) {
            return snapshotDiff(maxRows, null);
        }

        /**
         * Walks only used slots, subtracts the previous snapshot's count and total, resets each slot's max to 0,
         * forwards every active method's delta to {@code consumer} (when non-null), and returns up to
         * {@code maxRows} rows ordered by descending {@code totalNs}.
         */
        Snapshot snapshotDiff(int maxRows, DeltaConsumer consumer) {
            int n = table.publishedUsed;
            int[] slots = table.usedSlots;
            int[] kArr = table.keys;
            long[] cArr = table.counts;
            long[] tArr = table.totals;
            long[] mArr = table.maxes;

            boolean collectRows = maxRows > 0;
            RawRow[] collected = collectRows ? new RawRow[Math.min(n, 256)] : null;
            int activeCount = 0;
            long totalCalls = 0L;

            for (int i = 0; i < n; i++) {
                int s = slots[i];
                long curCount = cArr[s];
                long curTotal = tArr[s];
                long slotMax = mArr[s];
                mArr[s] = 0L;

                long deltaCount = curCount - prevCounts[s];
                if (deltaCount < 0L) {
                    deltaCount = 0L;
                }
                long deltaTotal = curTotal - prevTotals[s];
                if (deltaTotal < 0L) {
                    deltaTotal = 0L;
                }
                prevCounts[s] = curCount;
                prevTotals[s] = curTotal;

                if (deltaCount > 0L) {
                    totalCalls += deltaCount;
                    int methodId = kArr[s];
                    if (consumer != null) {
                        consumer.accept(methodId, deltaCount, deltaTotal);
                    }
                    if (collectRows) {
                        if (activeCount == collected.length) {
                            collected = Arrays.copyOf(collected, Math.max(16, collected.length * 2));
                        }
                        collected[activeCount++] = new RawRow(methodId, deltaCount, deltaTotal, slotMax);
                    } else {
                        activeCount++;
                    }
                }
            }

            if (table.zeroUsed) {
                long curCount = table.zeroCount;
                long curTotal = table.zeroTotal;
                long slotMax = table.zeroMax;
                table.zeroMax = 0L;
                long deltaCount = curCount - prevZeroCount;
                if (deltaCount < 0L) {
                    deltaCount = 0L;
                }
                long deltaTotal = curTotal - prevZeroTotal;
                if (deltaTotal < 0L) {
                    deltaTotal = 0L;
                }
                prevZeroCount = curCount;
                prevZeroTotal = curTotal;
                if (deltaCount > 0L) {
                    totalCalls += deltaCount;
                    if (consumer != null) {
                        consumer.accept(0, deltaCount, deltaTotal);
                    }
                    if (collectRows) {
                        if (activeCount == collected.length) {
                            collected = Arrays.copyOf(collected, Math.max(16, collected.length * 2));
                        }
                        collected[activeCount++] = new RawRow(0, deltaCount, deltaTotal, slotMax);
                    } else {
                        activeCount++;
                    }
                }
            }

            long curUntracked = table.untracked;
            long deltaUntracked = curUntracked - prevUntracked;
            if (deltaUntracked < 0L) {
                deltaUntracked = 0L;
            }
            prevUntracked = curUntracked;
            totalCalls += deltaUntracked;

            RawRow[] top;
            if (collectRows) {
                Arrays.sort(collected, 0, activeCount, (a, b) -> {
                    int cmp = Long.compare(b.totalNs, a.totalNs);
                    if (cmp != 0) return cmp;
                    cmp = Long.compare(b.count, a.count);
                    if (cmp != 0) return cmp;
                    return Integer.compare(a.methodId, b.methodId);
                });
                int keep = Math.min(activeCount, maxRows);
                top = Arrays.copyOf(collected, keep);
            } else {
                top = new RawRow[0];
            }
            boolean truncated = table.full || deltaUntracked > 0L || activeCount > Math.max(0, maxRows);
            return new Snapshot(top, totalCalls, deltaUntracked, truncated);
        }

        /** Advances the baseline to current counters and clears slot maxes without emitting a snapshot. */
        void advanceBaseline() {
            int n = table.publishedUsed;
            int[] slots = table.usedSlots;
            long[] cArr = table.counts;
            long[] tArr = table.totals;
            long[] mArr = table.maxes;
            for (int i = 0; i < n; i++) {
                int s = slots[i];
                prevCounts[s] = cArr[s];
                prevTotals[s] = tArr[s];
                mArr[s] = 0L;
            }
            if (table.zeroUsed) {
                prevZeroCount = table.zeroCount;
                prevZeroTotal = table.zeroTotal;
                table.zeroMax = 0L;
            }
            prevUntracked = table.untracked;
        }
    }
}
