package io.github.risyadul.lionscope

import java.util.ArrayDeque
import java.util.HashMap
import java.util.HashSet
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.locks.LockSupport

/**
 * Paces and coordinates flushing pre-session [StartupNetworkBuffer] exchanges onto a verified Protocol 16
 * [LinkPort] (ADR 0005, issue #79).
 *
 * - Keeps steady-state flush throughput at or below 50 lines/s ([PACED_FLUSH_MAX_LINES] = 32 lines per
 *   [DEFAULT_CHUNK_DELAY_MS] = 700 ms, ~45.7 lines/s) and deducts concurrent live HTTP lines recorded via
 *   [recordLiveLine] from each paced chunk's line budget so startup replay leaves generous headroom under the
 *   server gateway's 100 lines/s limit for live traffic, heartbeats, screen updates, and timeline spans.
 * - Reports any startup buffer eviction count as `dropped` on the first flushed startup `httpRequest`.
 * - Coordinates in-flight startup exchanges race-free so `httpRequest` always precedes `httpResponse`.
 * - If the background flush thread fails to start, clears remaining queued entries immediately instead of leaving
 *   [pendingFlush] stranded.
 */
internal class StartupNetworkFlusher(
    private val lock: Any,
    private val chunkDelayMs: Long = DEFAULT_CHUNK_DELAY_MS,
    private val sleepNanos: (Long) -> Unit = LockSupport::parkNanos,
    private val threadStarter: (Runnable) -> Thread = defaultThreadStarter,
    private val onFailure: (String, Throwable) -> Unit,
    private val isSessionStillValid: (LinkPort, Int) -> Boolean,
) {
    private val pendingFlush = ArrayDeque<StartupNetworkBuffer.BufferedExchange>()
    private val pendingFlushById = HashMap<Int, StartupNetworkBuffer.BufferedExchange>()
    private val flushedInFlightIds = HashSet<Int>()
    private val liveLinesSinceChunk = AtomicInteger(0)

    private var flushedGeneration = -1
    private var evictionsToReport = 0
    private var flushThread: Thread? = null
    private var flushActive = false
    private var closed = false

    /** Counts one live `httpRequest` or `httpResponse` line sent on the link against the paced flush budget. */
    fun recordLiveLine() {
        if (flushedGeneration >= 0) {
            liveLinesSinceChunk.incrementAndGet()
        }
    }

    /** Queues [snapshot] under [lock] for session [sessionGeneration]. Call [flushInitialAndSchedule] outside [lock]. */
    fun prepareLocked(snapshot: StartupNetworkBuffer.FlushSnapshot, sessionGeneration: Int) {
        clearStateLocked()
        flushedGeneration = sessionGeneration
        evictionsToReport = snapshot.evictedCount.coerceIn(0, MAX_HTTP_DROPPED)
        liveLinesSinceChunk.set(0)
        for (entry in snapshot.exchanges) {
            pendingFlush.addLast(entry)
            pendingFlushById[entry.id] = entry
        }
        flushActive = pendingFlush.isNotEmpty()
    }

    /** Resets all flush queues/in-flight tracking under [lock] and returns any running flush thread to stop. */
    fun resetLocked(): Thread? = clearStateLocked()

    /** Permanently stops flushing under [lock] (test teardown) and returns any running flush thread to stop. */
    fun closeLocked(): Thread? {
        closed = true
        return clearStateLocked()
    }

    /** Stops a thread returned by [resetLocked] or [closeLocked] outside [lock]. */
    fun stopThread(thread: Thread?) {
        if (thread != null && thread !== Thread.currentThread()) {
            LockSupport.unpark(thread)
            thread.interrupt()
        }
    }

    /** Emits the initial burst outside [lock] and paces any remaining startup exchanges on a background thread. */
    fun flushInitialAndSchedule(targetLink: LinkPort, expectedGen: Int) {
        val hasMore = emitBatch(targetLink, expectedGen, INITIAL_FLUSH_MAX_LINES, FLUSH_CHUNK_MAX_BYTES)
        if (!hasMore) {
            synchronized(lock) {
                if (flushedGeneration == expectedGen && pendingFlush.isEmpty()) flushActive = false
            }
            return
        }
        if (chunkDelayMs <= 0L) {
            while (emitBatch(targetLink, expectedGen, PACED_FLUSH_MAX_LINES, FLUSH_CHUNK_MAX_BYTES)) {
                // Drain synchronously when pacing delay is disabled (unit tests).
            }
            synchronized(lock) {
                if (flushedGeneration == expectedGen && pendingFlush.isEmpty()) flushActive = false
            }
            return
        }
        startFlushThread(targetLink, expectedGen)
    }

    /**
     * Handles a startup exchange that began before the verified v16 session connected and reached `sendRequest`
     * afterwards. Must be called under [lock]; if non-null is returned, call [emitSingleRequest] outside [lock].
     */
    fun acceptLateRequestLocked(
        record: HttpRequestRecord,
        sessionGeneration: Int,
        targetLink: LinkPort?,
    ): HttpRequestRecord? {
        if (flushedGeneration != sessionGeneration || targetLink == null) return null
        val adjusted = applyEvictionsLocked(record)
        val entry = StartupNetworkBuffer.BufferedExchange(
            id = adjusted.id,
            request = adjusted,
            response = null,
            bytes = 0L,
        )
        if (pendingFlush.isNotEmpty() && flushActive) {
            pendingFlush.addLast(entry)
            pendingFlushById[entry.id] = entry
            return null
        }
        pendingFlushById[entry.id] = entry
        return adjusted
    }

    /**
     * Handles a startup `httpResponse` arriving after the verified v16 session took the startup buffer. Must be
     * called under [lock]; returns:
     * - `ResponseRoute.ATTACHED`: attached to an entry still queued/emitting (do not send directly);
     * - `ResponseRoute.SEND_DIRECT`: request already emitted, caller should call [sendResponseOnLink] outside [lock];
     * - `ResponseRoute.IGNORED`: unknown/evicted/stale exchange.
     */
    fun routeLateResponseLocked(record: HttpResponseRecord, sessionGeneration: Int): ResponseRoute {
        if (flushedGeneration != sessionGeneration) return ResponseRoute.IGNORED
        val pending = pendingFlushById[record.id]
        if (pending != null) {
            return if (pending.response == null) {
                pending.response = record
                ResponseRoute.ATTACHED
            } else {
                ResponseRoute.IGNORED
            }
        }
        return if (flushedInFlightIds.remove(record.id)) {
            ResponseRoute.SEND_DIRECT
        } else {
            ResponseRoute.IGNORED
        }
    }

    /** Emits a single late startup request outside [lock] using the same race-free handoff as [emitBatch]. */
    fun emitSingleRequest(targetLink: LinkPort, record: HttpRequestRecord, expectedGen: Int) {
        sendRequestOnLink(targetLink, record)
        val responseToSend = synchronized(lock) {
            val entry = pendingFlushById.remove(record.id)
            if (!isSessionStillValid(targetLink, expectedGen)) return
            val res = entry?.response
            if (res == null) {
                flushedInFlightIds.add(record.id)
            }
            res
        }
        if (responseToSend != null) {
            sendResponseOnLink(targetLink, responseToSend)
        }
    }

    fun sendResponseOnLink(targetLink: LinkPort, record: HttpResponseRecord) {
        targetLink.sendV7(record.sizeHint()) {
            if (!targetLink.isServerVerified || !DeviceLink.speaks(targetLink.negotiatedVersion, DEVICE_PROTOCOL_V16)) {
                return@sendV7 null
            }
            HttpMessages.httpResponse(record, originalValues = true)
        }
    }

    internal fun isFlushedSessionLocked(sessionGeneration: Int): Boolean = flushedGeneration == sessionGeneration

    internal fun pendingCountLocked(): Int = pendingFlush.size

    private fun sendRequestOnLink(targetLink: LinkPort, record: HttpRequestRecord) {
        targetLink.sendV7(record.sizeHint()) {
            if (!targetLink.isServerVerified || !DeviceLink.speaks(targetLink.negotiatedVersion, DEVICE_PROTOCOL_V16)) {
                return@sendV7 null
            }
            HttpMessages.httpRequest(record, originalValues = true, protocol16 = true)
        }
    }

    private fun applyEvictionsLocked(record: HttpRequestRecord): HttpRequestRecord {
        val extra = evictionsToReport
        if (extra <= 0) return record
        evictionsToReport = 0
        val totalDropped = (record.dropped.toLong() + extra.toLong()).coerceAtMost(MAX_HTTP_DROPPED.toLong()).toInt()
        return HttpRequestRecord(
            id = record.id,
            ts = record.ts,
            method = record.method,
            url = record.url,
            headers = record.headers,
            body = record.body,
            mockId = record.mockId,
            dropped = totalDropped,
            lib = record.lib,
            startup = true,
        )
    }

    /**
     * Emits up to [maxLines] / [maxBytes] of buffered startup exchanges onto [targetLink].
     * Returns true if more exchanges remain queued in [pendingFlush] for the same session [expectedGen].
     */
    private fun emitBatch(
        targetLink: LinkPort,
        expectedGen: Int,
        maxLines: Int,
        maxBytes: Int,
    ): Boolean {
        var linesSent = 0
        var bytesSent = 0
        while (true) {
            var requestToSend: HttpRequestRecord? = null
            val entry = synchronized(lock) {
                if (!isSessionStillValid(targetLink, expectedGen)) return false
                val head = pendingFlush.peekFirst() ?: return false
                val estLines = if (head.response != null) 2 else 1
                val estBytes = head.request.sizeHint() + (head.response?.sizeHint() ?: 0)
                if (linesSent > 0 && (linesSent + estLines > maxLines || bytesSent + estBytes > maxBytes)) {
                    return true
                }
                pendingFlush.pollFirst()?.also {
                    requestToSend = applyEvictionsLocked(it.request)
                }
            } ?: return false

            val req = requestToSend ?: entry.request
            try {
                sendRequestOnLink(targetLink, req)
            } catch (t: Throwable) {
                synchronized(lock) { pendingFlushById.remove(entry.id) }
                throw t
            }
            linesSent += 1
            bytesSent += req.sizeHint()

            val responseToSend = synchronized(lock) {
                pendingFlushById.remove(entry.id)
                if (!isSessionStillValid(targetLink, expectedGen)) return false
                val res = entry.response
                if (res == null) {
                    flushedInFlightIds.add(entry.id)
                }
                res
            }
            if (responseToSend != null) {
                sendResponseOnLink(targetLink, responseToSend)
                linesSent += 1
                bytesSent += responseToSend.sizeHint()
            }
        }
    }

    private fun startFlushThread(targetLink: LinkPort, expectedGen: Int) {
        synchronized(lock) {
            if (closed || !isSessionStillValid(targetLink, expectedGen) || pendingFlush.isEmpty()) {
                if (flushedGeneration == expectedGen) flushActive = false
                return
            }
        }
        try {
            val started = threadStarter(Runnable { runPacedFlush(targetLink, expectedGen) })
            val stopImmediately = synchronized(lock) {
                if (closed || !isSessionStillValid(targetLink, expectedGen) || pendingFlush.isEmpty()) {
                    if (flushedGeneration == expectedGen) flushActive = false
                    true
                } else {
                    flushThread = started
                    false
                }
            }
            if (stopImmediately) {
                stopThread(started)
            }
        } catch (t: Throwable) {
            // Never leave pendingFlush stranded when thread creation fails (including pthread_create OOM).
            synchronized(lock) {
                flushThread = null
                if (flushedGeneration == expectedGen) {
                    clearPendingFlushLocked()
                }
            }
            if (t is VirtualMachineError && t !is OutOfMemoryError) throw t
            if (t is ThreadDeath || t is LinkageError) throw t
            onFailure("startup-flush", t)
        }
    }

    private fun runPacedFlush(targetLink: LinkPort, expectedGen: Int) {
        try {
            lowerThreadPriority()
            val delayNs = TimeUnit.MILLISECONDS.toNanos(chunkDelayMs.coerceAtLeast(1L))
            while (true) {
                sleepNanos(delayNs)
                if (Thread.interrupted()) {
                    val stillValid = synchronized(lock) {
                        !closed && isSessionStillValid(targetLink, expectedGen)
                    }
                    if (!stillValid) return
                }
                // Share the device-side line budget with live HTTP traffic while guaranteeing forward progress.
                val liveUsed = liveLinesSinceChunk.getAndSet(0).coerceAtLeast(0)
                val chunkLines = (PACED_FLUSH_MAX_LINES - liveUsed).coerceAtLeast(MIN_PACED_LINES_PER_CHUNK)
                val hasMore = emitBatch(targetLink, expectedGen, chunkLines, FLUSH_CHUNK_MAX_BYTES)
                if (!hasMore) return
            }
        } catch (t: Throwable) {
            // Never leave pendingFlush stranded after a mid-flush error.
            synchronized(lock) {
                if (flushedGeneration == expectedGen) {
                    clearPendingFlushLocked()
                }
            }
            if (isFatal(t)) throw t
            onFailure("startup-flush", t)
        } finally {
            synchronized(lock) {
                if (flushThread === Thread.currentThread()) {
                    flushThread = null
                }
                if (flushedGeneration == expectedGen && pendingFlush.isEmpty()) {
                    flushActive = false
                }
            }
        }
    }

    private fun clearPendingFlushLocked() {
        for (entry in pendingFlush) {
            pendingFlushById.remove(entry.id)
        }
        pendingFlush.clear()
        flushActive = false
    }

    private fun clearStateLocked(): Thread? {
        pendingFlush.clear()
        pendingFlushById.clear()
        flushedInFlightIds.clear()
        flushedGeneration = -1
        evictionsToReport = 0
        liveLinesSinceChunk.set(0)
        val t = flushThread
        flushThread = null
        flushActive = false
        return t
    }

    internal enum class ResponseRoute {
        ATTACHED,
        SEND_DIRECT,
        IGNORED,
    }

    companion object {
        private const val FLUSH_THREAD_NAME = "lionscope-net-startup-flush"

        internal val defaultThreadStarter: (Runnable) -> Thread = { task ->
            Thread(task, FLUSH_THREAD_NAME).apply {
                isDaemon = true
                start()
            }
        }

        /** First immediate startup flush burst (lines): leaves headroom under DeviceGateway's 200-line burst. */
        internal const val INITIAL_FLUSH_MAX_LINES = 40

        /** Paced startup flush chunks: 32 lines / 700 ms (~45.7 lines/s, <= 50 lines/s). */
        internal const val PACED_FLUSH_MAX_LINES = 32
        internal const val MIN_PACED_LINES_PER_CHUNK = 4
        internal const val DEFAULT_CHUNK_DELAY_MS = 700L

        /** Per-chunk sizeHint budget: keeps DeviceLink's 2 MiB OutboundQueue from ever overflowing during flush. */
        internal const val FLUSH_CHUNK_MAX_BYTES = 512 * 1024
    }
}
