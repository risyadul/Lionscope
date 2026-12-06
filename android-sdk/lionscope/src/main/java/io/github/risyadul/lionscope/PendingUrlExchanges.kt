package io.github.risyadul.lionscope

import java.lang.ref.ReferenceQueue
import java.lang.ref.WeakReference
import java.util.LinkedHashMap

/**
 * Bounded tracker for in-flight `HttpURLConnection` exchanges that have not yet finished.
 *
 * Keeps exchanges open until their stream reaches EOF / exact `Content-Length` / `close()` or `disconnect()` is
 * called — so late body reads are captured — while guaranteeing bounded memory, timely headers-only completion,
 * and zero leaked `api` spans:
 * - A single lazily started daemon thread (`lionscope-url-reaper`) blocks on `ReferenceQueue.remove(...)` so
 *   garbage-collected wrappers (when no stream was opened) or garbage-collected response streams are finalized
 *   immediately on their own with zero further `HttpURLConnection` activity.
 * - Headers-only exchanges whose wrapper remains strongly reachable without opening a stream finalize once
 *   [idleHeadersTimeoutMs] (default 15 s) elapses after headers were read, recording headers timing and a
 *   body-not-captured marker (`text = null`); streams opened within that window cancel the idle cutoff and
 *   capture the full body, while streams opened after the cutoff pass through untouched.
 * - At most [maxPending] exchanges are tracked at once. When the cap is exceeded, finished entries are dropped
 *   first, then the oldest unopened idle exchange (headers-only first, then pre-headers), and only as a last
 *   resort the oldest actively-read stream (whose partial body is marked `truncated` with its last-read end time).
 * - Ending a profiling session finalizes all remaining pending exchanges while the link can still send.
 */
internal class PendingUrlExchanges(
    private val maxPending: Int = DEFAULT_MAX_PENDING,
    private val idleHeadersTimeoutMs: Long = DEFAULT_IDLE_HEADERS_TIMEOUT_MS,
    private val nanoTime: () -> Long = System::nanoTime,
    private val enableBackgroundReaper: Boolean = true,
) {
    private class TrackedRef(
        referent: Any,
        queue: ReferenceQueue<Any>,
        val exchange: UrlConnectionExchange,
    ) : WeakReference<Any>(referent, queue)

    private class Entry(
        val exchange: UrlConnectionExchange,
        var activeRef: TrackedRef?,
        var headersRead: Boolean = false,
        var headersReadAtNanos: Long = 0L,
        var streamOpened: Boolean = false,
    )

    private val lock = Any()
    private val refQueue = ReferenceQueue<Any>()
    private val entries = LinkedHashMap<UrlConnectionExchange, Entry>()

    private var reaperThread: Thread? = null
    private var waitingDeadlineNanos: Long = Long.MAX_VALUE
    private var stopped: Boolean = false

    fun track(exchange: UrlConnectionExchange, wrapper: Any?) {
        if (exchange.isResponseSent()) return
        val toFinish = ArrayList<UrlConnectionExchange>(2)
        synchronized(lock) {
            drainClearedRefsLocked(toFinish)
            if (exchange.isResponseSent() || entries.containsKey(exchange)) return@synchronized
            val ref = wrapper?.let { TrackedRef(it, refQueue, exchange) }
            entries[exchange] = Entry(exchange, ref)
            evictOverCapLocked(toFinish, protectedExchange = exchange)
            ensureReaperStartedLocked()
        }
        finishAllOutOfLock(toFinish)
    }

    fun onHeadersRead(exchange: UrlConnectionExchange) {
        if (exchange.isResponseSent()) return
        val toFinish = ArrayList<UrlConnectionExchange>(1)
        var threadToWake: Thread? = null
        synchronized(lock) {
            drainClearedRefsLocked(toFinish)
            val entry = entries[exchange]
            if (entry != null && !entry.streamOpened) {
                if (!entry.headersRead) {
                    entry.headersRead = true
                    entry.headersReadAtNanos = nanoTime()
                }
                ensureReaperStartedLocked()
                if (idleHeadersTimeoutMs > 0L) {
                    val deadline = entry.headersReadAtNanos + idleHeadersTimeoutMs * NANOS_PER_MS
                    if (deadline < waitingDeadlineNanos) {
                        threadToWake = reaperThread
                    }
                }
            }
        }
        threadToWake?.interrupt()
        finishAllOutOfLock(toFinish)
    }

    fun onStreamOpened(exchange: UrlConnectionExchange, stream: Any) {
        if (exchange.isResponseSent()) return
        val toFinish = ArrayList<UrlConnectionExchange>(1)
        synchronized(lock) {
            drainClearedRefsLocked(toFinish)
            if (exchange.isResponseSent()) {
                entries.remove(exchange)
            } else {
                val entry = entries[exchange]
                if (entry != null) {
                    entry.headersRead = true
                    entry.streamOpened = true
                    // Switch GC tracking to the opened stream so dropping the wrapper in URL.openStream()
                    // never finalizes an actively-read stream prematurely.
                    entry.activeRef = TrackedRef(stream, refQueue, exchange)
                } else {
                    // Re-track if removed concurrently while still unfinished so GC and session end never lose it.
                    entries[exchange] = Entry(
                        exchange = exchange,
                        activeRef = TrackedRef(stream, refQueue, exchange),
                        headersRead = true,
                        streamOpened = true,
                    )
                    evictOverCapLocked(toFinish, protectedExchange = exchange)
                    ensureReaperStartedLocked()
                }
            }
        }
        finishAllOutOfLock(toFinish)
    }

    fun untrack(exchange: UrlConnectionExchange) {
        val toFinish = ArrayList<UrlConnectionExchange>(1)
        synchronized(lock) {
            entries.remove(exchange)
            drainClearedRefsLocked(toFinish)
        }
        finishAllOutOfLock(toFinish)
    }

    /** Polls the GC reference queue and expires any headers-only exchanges past [idleHeadersTimeoutMs]. */
    fun reapCollected() {
        val abandoned = ArrayList<UrlConnectionExchange>()
        val timedOut = ArrayList<UrlConnectionExchange>()
        synchronized(lock) {
            drainClearedRefsLocked(abandoned)
            collectExpiredIdleHeadersLocked(nanoTime(), timedOut)
        }
        finishAllOutOfLock(abandoned)
        finishIdleHeadersOutOfLock(timedOut)
    }

    /** Finalizes all currently tracked exchanges (e.g. when a profiling session ends). */
    fun finishAll() {
        val toFinish: List<UrlConnectionExchange>
        synchronized(lock) {
            if (entries.isEmpty()) return
            toFinish = ArrayList(entries.keys)
            entries.clear()
        }
        finishAllOutOfLock(toFinish)
    }

    /** Finalizes only currently tracked startup-buffered exchanges, leaving live exchanges untouched. */
    fun finishStartupOnly() {
        val toFinish = ArrayList<UrlConnectionExchange>()
        synchronized(lock) {
            if (entries.isEmpty()) return
            val iter = entries.entries.iterator()
            while (iter.hasNext()) {
                val exchange = iter.next().key
                if (exchange.isStartup()) {
                    iter.remove()
                    toFinish.add(exchange)
                }
            }
        }
        finishAllOutOfLock(toFinish)
    }

    /** Stops the background reaper thread cleanly (used in test teardown). */
    fun close() {
        val thread: Thread?
        synchronized(lock) {
            stopped = true
            thread = reaperThread
            reaperThread = null
        }
        thread?.interrupt()
    }

    internal fun pendingCount(): Int = synchronized(lock) { entries.size }

    private fun ensureReaperStartedLocked() {
        if (!enableBackgroundReaper || stopped || reaperThread != null) return
        val thread = Thread(::reaperLoop, REAPER_THREAD_NAME).apply {
            isDaemon = true
        }
        reaperThread = thread
        thread.start()
    }

    private fun reaperLoop() {
        while (true) {
            val abandoned = ArrayList<UrlConnectionExchange>(2)
            val timedOut = ArrayList<UrlConnectionExchange>(2)
            val waitMs: Long
            synchronized(lock) {
                if (stopped) return
                drainClearedRefsLocked(abandoned)
                val now = nanoTime()
                collectExpiredIdleHeadersLocked(now, timedOut)
                val nextDeadline = nextIdleHeadersDeadlineLocked()
                waitingDeadlineNanos = nextDeadline
                waitMs = if (nextDeadline == Long.MAX_VALUE) {
                    0L
                } else {
                    ((nextDeadline - now + NANOS_PER_MS - 1L) / NANOS_PER_MS).coerceAtLeast(1L)
                }
            }
            finishAllOutOfLock(abandoned)
            finishIdleHeadersOutOfLock(timedOut)

            val removed = try {
                refQueue.remove(waitMs)
            } catch (_: InterruptedException) {
                // Woken for an earlier headers-only idle deadline or close().
                null
            }
            if (removed is TrackedRef) {
                val collected = ArrayList<UrlConnectionExchange>(2)
                synchronized(lock) {
                    if (stopped) return
                    handleClearedRefLocked(removed, collected)
                    drainClearedRefsLocked(collected)
                }
                finishAllOutOfLock(collected)
            }
        }
    }

    private fun nextIdleHeadersDeadlineLocked(): Long {
        if (idleHeadersTimeoutMs <= 0L) return Long.MAX_VALUE
        val timeoutNanos = idleHeadersTimeoutMs * NANOS_PER_MS
        var earliest = Long.MAX_VALUE
        for (entry in entries.values) {
            if (entry.headersRead && !entry.streamOpened) {
                val deadline = entry.headersReadAtNanos + timeoutNanos
                if (deadline < earliest) earliest = deadline
            }
        }
        return earliest
    }

    private fun collectExpiredIdleHeadersLocked(nowNanos: Long, out: MutableList<UrlConnectionExchange>) {
        if (idleHeadersTimeoutMs <= 0L) return
        val timeoutNanos = idleHeadersTimeoutMs * NANOS_PER_MS
        val iter = entries.entries.iterator()
        while (iter.hasNext()) {
            val entry = iter.next().value
            if (entry.headersRead && !entry.streamOpened && nowNanos - entry.headersReadAtNanos >= timeoutNanos) {
                iter.remove()
                out.add(entry.exchange)
            }
        }
    }

    private fun evictOverCapLocked(
        out: MutableList<UrlConnectionExchange>,
        protectedExchange: UrlConnectionExchange,
    ) {
        if (entries.size <= maxPending) return
        // 1. Drop any entries whose exchange has already finished.
        val iter = entries.entries.iterator()
        while (iter.hasNext()) {
            val e = iter.next()
            if (e.key !== protectedExchange && e.key.isResponseSent()) {
                iter.remove()
            }
        }
        // 2. Evict oldest idle exchanges before truncating actively-read streams.
        while (entries.size > maxPending) {
            val victim = findEvictionVictimLocked(protectedExchange) ?: break
            entries.remove(victim)
            out.add(victim)
        }
    }

    private fun findEvictionVictimLocked(protectedExchange: UrlConnectionExchange): UrlConnectionExchange? {
        var oldestIdleHeaders: UrlConnectionExchange? = null
        var oldestIdlePreHeaders: UrlConnectionExchange? = null
        var oldestActiveStream: UrlConnectionExchange? = null
        for (entry in entries.values) {
            val ex = entry.exchange
            if (ex === protectedExchange) continue
            when {
                !entry.streamOpened && entry.headersRead -> {
                    if (oldestIdleHeaders == null) oldestIdleHeaders = ex
                }
                !entry.streamOpened -> {
                    if (oldestIdlePreHeaders == null) oldestIdlePreHeaders = ex
                }
                else -> {
                    if (oldestActiveStream == null) oldestActiveStream = ex
                }
            }
        }
        return oldestIdleHeaders ?: oldestIdlePreHeaders ?: oldestActiveStream
    }

    private fun drainClearedRefsLocked(out: MutableList<UrlConnectionExchange>) {
        while (true) {
            val ref = refQueue.poll() as? TrackedRef ?: break
            handleClearedRefLocked(ref, out)
        }
    }

    private fun handleClearedRefLocked(ref: TrackedRef, out: MutableList<UrlConnectionExchange>) {
        val entry = entries[ref.exchange] ?: return
        if (entry.activeRef === ref) {
            entries.remove(ref.exchange)
            out.add(ref.exchange)
        }
    }

    private fun finishAllOutOfLock(exchanges: List<UrlConnectionExchange>) {
        for (exchange in exchanges) {
            exchange.finishAbandoned()
        }
    }

    private fun finishIdleHeadersOutOfLock(exchanges: List<UrlConnectionExchange>) {
        for (exchange in exchanges) {
            exchange.finishHeadersIdleTimeout()
        }
    }

    companion object {
        const val DEFAULT_MAX_PENDING = 64
        const val DEFAULT_IDLE_HEADERS_TIMEOUT_MS = 15_000L
        private const val NANOS_PER_MS = 1_000_000L
        private const val REAPER_THREAD_NAME = "lionscope-url-reaper"
    }
}
