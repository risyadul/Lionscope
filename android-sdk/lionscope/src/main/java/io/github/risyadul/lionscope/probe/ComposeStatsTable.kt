package io.github.risyadul.lionscope.probe

import io.github.risyadul.lionscope.MethodStatsRow
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicLong

/**
 * Bounded, thread-safe per-composable aggregate table for Protocol 16 `methodStats` (ADR 0005).
 *
 * <p>Allocated lazily on the first recorded composable invocation (zero bytes for non-Compose apps). Updating an
 * existing composable is lock-free (`AtomicLong`, API 23 compatible); first-time insertion takes [insertLock] and
 * stops at [maxEntries] (counting overflow into [untracked] and flagging `truncated = true`).
 *
 * <p>The recorder's sender thread owns [Snapshotter] exclusively to compute per-visit diffs off the main thread.
 */
internal class ComposeStatsTable(
    val maxEntries: Int = DEFAULT_MAX_ENTRIES,
) {
    init {
        require(maxEntries >= 1) { "maxEntries must be >= 1, got $maxEntries" }
    }

    internal class Entry(
        val name: String,
        val lib: String,
    ) {
        val count = AtomicLong(0L)
        val totalNs = AtomicLong(0L)
        val maxNs = AtomicLong(0L)

        fun record(durNs: Long) {
            val d = durNs.coerceAtLeast(0L)
            count.incrementAndGet()
            totalNs.addAndGet(d)
            var cur = maxNs.get()
            while (d > cur) {
                if (maxNs.compareAndSet(cur, d)) break
                cur = maxNs.get()
            }
        }
    }

    internal data class Snapshot(
        val rows: List<MethodStatsRow>,
        val untrackedCalls: Long,
        val truncated: Boolean,
    )

    private val entriesMap = ConcurrentHashMap<String, Entry>()
    private val insertLock = Any()
    internal val entries: Array<Entry?> = arrayOfNulls(maxEntries)

    @Volatile
    internal var publishedUsed: Int = 0
        private set

    @Volatile
    internal var full: Boolean = false
        private set

    internal val untracked = AtomicLong(0L)

    /** Records one completed composable invocation and returns its [Entry] for steady-state caching (or null if full). */
    fun record(key: String, name: String, lib: String, durNs: Long): Entry? {
        var entry = entriesMap[key]
        if (entry == null) {
            if (full) {
                untracked.incrementAndGet()
                return null
            }
            entry = insert(key, name, lib)
            if (entry == null) {
                untracked.incrementAndGet()
                return null
            }
        }
        entry.record(durNs)
        return entry
    }

    private fun insert(key: String, name: String, lib: String): Entry? = synchronized(insertLock) {
        entriesMap[key]?.let { return@synchronized it }
        val idx = publishedUsed
        if (idx >= maxEntries) {
            full = true
            return@synchronized null
        }
        val created = Entry(name = name, lib = lib)
        entries[idx] = created
        entriesMap[key] = created
        publishedUsed = idx + 1
        if (idx + 1 >= maxEntries) {
            full = true
        }
        created
    }

    fun usedEntryCount(): Int = publishedUsed

    fun isFull(): Boolean = full

    /**
     * Sender-thread-only snapshotter holding the previous visit's count and total arrays.
     * Composition threads never reset the live table; diffs are computed here off the main thread.
     */
    internal class Snapshotter(val table: ComposeStatsTable) {
        private val prevCounts = LongArray(table.maxEntries)
        private val prevTotals = LongArray(table.maxEntries)
        private var prevUntracked = 0L

        /**
         * Walks only used entries, subtracts the previous snapshot's count and total, resets each entry's max to 0,
         * and returns up to [maxRows] rows ordered by descending `totalNs`.
         */
        fun snapshotDiff(maxRows: Int): Snapshot {
            val n = table.publishedUsed
            val arr = table.entries
            val collected = ArrayList<MethodStatsRow>()

            for (i in 0 until n) {
                val entry = arr[i] ?: continue
                val curCount = entry.count.get()
                val curTotal = entry.totalNs.get()
                val slotMax = entry.maxNs.getAndSet(0L)

                val deltaCount = (curCount - prevCounts[i]).coerceAtLeast(0L)
                val deltaTotal = (curTotal - prevTotals[i]).coerceAtLeast(0L)
                prevCounts[i] = curCount
                prevTotals[i] = curTotal

                if (deltaCount > 0L) {
                    collected.add(
                        MethodStatsRow(
                            lib = entry.lib,
                            method = entry.name,
                            count = deltaCount,
                            totalNs = deltaTotal,
                            maxNs = slotMax,
                        ),
                    )
                }
            }

            val curUntracked = table.untracked.get()
            val deltaUntracked = (curUntracked - prevUntracked).coerceAtLeast(0L)
            prevUntracked = curUntracked

            val limit = maxRows.coerceAtLeast(0)
            if (collected.size > 1) {
                collected.sortWith(ROW_ORDER)
            }
            val truncated = table.full || deltaUntracked > 0L || collected.size > limit
            val kept = if (collected.size > limit) collected.subList(0, limit).toList() else collected
            return Snapshot(rows = kept, untrackedCalls = deltaUntracked, truncated = truncated)
        }

        /** Advances the baseline to current counters and clears entry maxes without emitting a snapshot. */
        fun advanceBaseline() {
            val n = table.publishedUsed
            val arr = table.entries
            for (i in 0 until n) {
                val entry = arr[i] ?: continue
                prevCounts[i] = entry.count.get()
                prevTotals[i] = entry.totalNs.get()
                entry.maxNs.set(0L)
            }
            prevUntracked = table.untracked.get()
        }
    }

    companion object {
        /** Upper bound on distinct composable keys retained in memory per process. */
        const val DEFAULT_MAX_ENTRIES = 4_096

        internal val ROW_ORDER: Comparator<MethodStatsRow> =
            compareByDescending<MethodStatsRow> { it.totalNs }
                .thenByDescending { it.count }
                .thenBy { it.method ?: "" }
                .thenBy { it.lib }
    }
}
