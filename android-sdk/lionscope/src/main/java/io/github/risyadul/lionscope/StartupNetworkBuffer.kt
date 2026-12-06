package io.github.risyadul.lionscope

import android.app.Application
import android.os.Build
import android.os.SystemClock
import java.util.LinkedHashMap
import java.util.concurrent.locks.LockSupport

/**
 * Bounded in-memory startup buffer for HTTP exchanges captured before a verified Protocol 16 profiling session
 * connects (ADR 0005, issue #79).
 *
 * Enforces the confirmed limits:
 * - [windowMs] (default 30 s) monotonic startup window anchored at process start on API 24+
 *   (`Process.getStartUptimeMillis()`) and falling back to buffer start on API 23;
 * - at most [maxExchanges] (default 256) exchanges, evicting oldest first;
 * - at most [maxBytes] (default 2 MiB) total retained bytes (metadata, headers, and raw bodies capped at
 *   [MAX_HTTP_BODY_BYTES] = 64 KiB each), evicting oldest first.
 *
 * Exchanges are kept only in memory and drained exclusively by [takeForFlush] when a verified Protocol 16
 * profiling session connects within the window; otherwise they are dropped when the window expires (both checked
 * synchronously on every call and proactively on a lazily started daemon expiry thread) or when [drop] is called.
 */
internal class StartupNetworkBuffer(
    private val windowMs: Long = DEFAULT_STARTUP_WINDOW_MS,
    private val maxExchanges: Int = DEFAULT_MAX_EXCHANGES,
    private val maxBytes: Long = DEFAULT_MAX_BYTES,
    private val nanoTime: () -> Long = System::nanoTime,
    private val enableExpiryTimer: Boolean = true,
    private val onBackgroundExpired: (() -> Unit)? = null,
) {
    internal enum class State {
        IDLE,
        BUFFERING,
        FLUSHED,
        EXPIRED,
    }

    internal class BufferedExchange(
        val id: Int,
        val request: HttpRequestRecord,
        var response: HttpResponseRecord? = null,
        var bytes: Long,
    )

    internal class FlushSnapshot(
        val exchanges: List<BufferedExchange>,
        val evictedCount: Int = 0,
    )

    private val lock = Any()
    private val entries = LinkedHashMap<Int, BufferedExchange>()

    @Volatile
    var state: State = State.IDLE
        private set

    private var deadlineMonoNs: Long = 0L
    private var totalBytes: Long = 0L
    private var evictedCount: Int = 0
    private var expiryThread: Thread? = null
    private var expiryStopped: Boolean = false

    /**
     * Starts the startup window if still [State.IDLE], subtracting [elapsedSinceProcessStartMs] so the [windowMs]
     * budget is anchored at process start when known. Returns true if now [State.BUFFERING].
     */
    fun start(nowNanos: Long = nanoTime(), elapsedSinceProcessStartMs: Long = 0L): Boolean = synchronized(lock) {
        if (state != State.IDLE) return state == State.BUFFERING
        val remainingMs = (windowMs.coerceAtLeast(0L) - elapsedSinceProcessStartMs.coerceAtLeast(0L)).coerceAtLeast(0L)
        if (remainingMs == 0L) {
            state = State.EXPIRED
            return false
        }
        deadlineMonoNs = nowNanos + remainingMs * NANOS_PER_MS
        state = State.BUFFERING
        true
    }

    /** True while actively buffering within the startup window; expires and drops contents if past deadline. */
    fun isBuffering(nowNanos: Long = nanoTime()): Boolean = synchronized(lock) {
        if (state != State.BUFFERING) return false
        if (nowNanos >= deadlineMonoNs) {
            expireLocked()
            return false
        }
        true
    }

    /** Records a startup `httpRequest` (always with `startup = true`), evicting oldest entries past caps. */
    fun recordRequest(record: HttpRequestRecord, nowNanos: Long = nanoTime()): Boolean = synchronized(lock) {
        if (state != State.BUFFERING) return false
        if (nowNanos >= deadlineMonoNs) {
            expireLocked()
            return false
        }
        val reqBytes = requestBytes(record)
        if (maxExchanges <= 0 || maxBytes <= 0L || reqBytes > maxBytes) {
            evictedCount++
            return false
        }
        while (entries.isNotEmpty() && (entries.size >= maxExchanges || totalBytes + reqBytes > maxBytes)) {
            evictOldestLocked()
        }
        entries[record.id] = BufferedExchange(record.id, record, response = null, bytes = reqBytes)
        totalBytes += reqBytes
        ensureExpiryThreadLocked()
        true
    }

    /** Attaches a startup `httpResponse` to its buffered exchange (ignored if request was evicted or window expired). */
    fun recordResponse(record: HttpResponseRecord, nowNanos: Long = nanoTime()): Boolean = synchronized(lock) {
        if (state != State.BUFFERING) return false
        if (nowNanos >= deadlineMonoNs) {
            expireLocked()
            return false
        }
        val entry = entries[record.id] ?: return false
        if (entry.response != null) return false
        val resBytes = responseBytes(record)
        if (entry.bytes + resBytes > maxBytes) {
            entries.remove(record.id)
            totalBytes -= entry.bytes
            evictedCount++
            return false
        }
        while (totalBytes + resBytes > maxBytes) {
            if (!evictOldestOtherThanLocked(record.id)) {
                entries.remove(record.id)
                totalBytes -= entry.bytes
                evictedCount++
                return false
            }
        }
        entry.response = record
        entry.bytes += resBytes
        totalBytes += resBytes
        true
    }

    /**
     * Atomically drains all buffered startup exchanges for a newly connected verified Protocol 16 session and
     * transitions to [State.FLUSHED]. Returns null if not buffering or if the window already expired.
     */
    fun takeForFlush(nowNanos: Long = nanoTime()): FlushSnapshot? = synchronized(lock) {
        if (state != State.BUFFERING) return null
        if (nowNanos >= deadlineMonoNs) {
            expireLocked()
            return null
        }
        val copy = ArrayList<BufferedExchange>(entries.size)
        for (entry in entries.values) {
            copy.add(entry)
        }
        val evicted = evictedCount
        entries.clear()
        totalBytes = 0L
        state = State.FLUSHED
        stopExpiryThreadLocked()
        FlushSnapshot(copy, evictedCount = evicted)
    }

    /** Checks whether the startup window has elapsed and drops the buffer if so. Returns true if it expired now. */
    fun expireIfDue(nowNanos: Long = nanoTime()): Boolean = synchronized(lock) {
        if (state == State.BUFFERING && nowNanos >= deadlineMonoNs) {
            expireLocked()
            true
        } else {
            false
        }
    }

    /** Drops any buffered exchanges immediately (e.g. non-v16 session start, ineligible process, or teardown). */
    fun drop() {
        synchronized(lock) {
            entries.clear()
            totalBytes = 0L
            if (state != State.FLUSHED) {
                state = State.EXPIRED
            }
            stopExpiryThreadLocked()
        }
    }

    /** Stops the background expiry thread cleanly (test teardown). */
    fun close() {
        val thread = synchronized(lock) {
            expiryStopped = true
            val t = expiryThread
            expiryThread = null
            t
        }
        if (thread != null) {
            LockSupport.unpark(thread)
            thread.interrupt()
        }
    }

    internal fun size(): Int = synchronized(lock) { entries.size }

    internal fun bytesUsed(): Long = synchronized(lock) { totalBytes }

    internal fun evicted(): Int = synchronized(lock) { evictedCount }

    private fun evictOldestLocked() {
        val iter = entries.entries.iterator()
        if (iter.hasNext()) {
            val victim = iter.next().value
            iter.remove()
            totalBytes -= victim.bytes
            evictedCount++
        }
    }

    private fun evictOldestOtherThanLocked(protectedId: Int): Boolean {
        val iter = entries.entries.iterator()
        while (iter.hasNext()) {
            val next = iter.next()
            if (next.key != protectedId) {
                iter.remove()
                totalBytes -= next.value.bytes
                evictedCount++
                return true
            }
        }
        return false
    }

    private fun expireLocked() {
        entries.clear()
        totalBytes = 0L
        state = State.EXPIRED
        stopExpiryThreadLocked()
    }

    private fun ensureExpiryThreadLocked() {
        if (!enableExpiryTimer || expiryStopped || expiryThread != null) return
        val thread = Thread(::expiryLoop, EXPIRY_THREAD_NAME).apply {
            isDaemon = true
        }
        expiryThread = thread
        try {
            thread.start()
        } catch (t: Throwable) {
            expiryThread = null
            if (isFatal(t)) throw t
        }
    }

    private fun stopExpiryThreadLocked() {
        val thread = expiryThread
        expiryThread = null
        if (thread != null && thread !== Thread.currentThread()) {
            LockSupport.unpark(thread)
            thread.interrupt()
        }
    }

    private fun expiryLoop() {
        try {
            lowerThreadPriority()
            while (true) {
                val remainingNs = synchronized(lock) {
                    if (expiryStopped || state != State.BUFFERING) {
                        if (expiryThread === Thread.currentThread()) expiryThread = null
                        return
                    }
                    deadlineMonoNs - nanoTime()
                }
                if (remainingNs <= 0L) {
                    if (expireIfDue(nanoTime())) {
                        onBackgroundExpired?.invoke()
                        return
                    }
                    // Re-check loop in case state already changed.
                    continue
                }
                LockSupport.parkNanos(remainingNs)
                if (Thread.interrupted()) {
                    val done = synchronized(lock) { expiryStopped || state != State.BUFFERING }
                    if (done) return
                }
            }
        } catch (t: Throwable) {
            if (isFatal(t)) throw t
        } finally {
            synchronized(lock) {
                if (expiryThread === Thread.currentThread()) {
                    expiryThread = null
                }
            }
        }
    }

    companion object {
        /** Startup network buffer window from process start: 30 s (ADR 0005 confirmed decision 4). */
        const val DEFAULT_STARTUP_WINDOW_MS = 30_000L

        /** Maximum buffered startup HTTP exchanges (ADR 0005 confirmed decision 4). */
        const val DEFAULT_MAX_EXCHANGES = 256

        /** Maximum retained startup network buffer size including bodies: 2 MiB (ADR 0005 confirmed decision 4). */
        const val DEFAULT_MAX_BYTES = 2L * 1024 * 1024

        private const val NANOS_PER_MS = 1_000_000L
        private const val REQUEST_OVERHEAD_BYTES = 128L
        private const val RESPONSE_OVERHEAD_BYTES = 64L
        private const val HEADER_OVERHEAD_BYTES = 16L
        private const val BODY_OVERHEAD_BYTES = 32L
        private const val EXPIRY_THREAD_NAME = "lionscope-net-startup-expiry"
        private const val BUILD_INFO_CLASS = "io.github.risyadul.lionscope.internal.LionscopeBuildInfo"
        private const val MAIN_PROCESS_FIELD = "MAIN_PROCESS_NAME"

        internal fun defaultElapsedSinceProcessStartMs(): Long = try {
            val nowUptime = SystemClock.uptimeMillis()
            val startUptime = StartupTracker.readProcessStartUptime(nowUptime)
            (nowUptime - startUptime).coerceAtLeast(0L)
        } catch (_: Throwable) {
            0L
        }

        internal fun reflectBuildInfoMainProcessName(): String? = try {
            val clazz = Class.forName(BUILD_INFO_CLASS)
            clazz.getField(MAIN_PROCESS_FIELD).get(null) as? String
        } catch (_: Throwable) {
            null
        }

        internal fun readAndroidProcessName(): String? =
            if (Build.VERSION.SDK_INT >= 28) {
                try {
                    Application.getProcessName()
                } catch (_: Throwable) {
                    null
                }
            } else {
                null
            }

        internal fun ensureStartupFlag(record: HttpRequestRecord): HttpRequestRecord = if (record.startup) {
            record
        } else {
            HttpRequestRecord(
                id = record.id,
                ts = record.ts,
                method = record.method,
                url = record.url,
                headers = record.headers,
                body = record.body,
                mockId = record.mockId,
                dropped = record.dropped,
                lib = record.lib,
                startup = true,
            )
        }

        internal fun requestBytes(record: HttpRequestRecord): Long {
            var bytes = REQUEST_OVERHEAD_BYTES
            bytes += StackFrames.utf8Length(record.method)
            bytes += StackFrames.utf8Length(record.url)
            record.lib?.let { bytes += StackFrames.utf8Length(it) }
            for ((name, value) in record.headers) {
                bytes += HEADER_OVERHEAD_BYTES + StackFrames.utf8Length(name) + StackFrames.utf8Length(value)
            }
            record.body?.let { bytes += rawBodyBytes(it) }
            return bytes
        }

        internal fun responseBytes(record: HttpResponseRecord): Long {
            var bytes = RESPONSE_OVERHEAD_BYTES
            record.protocol?.let { bytes += StackFrames.utf8Length(it) }
            for ((name, value) in record.headers) {
                bytes += HEADER_OVERHEAD_BYTES + StackFrames.utf8Length(name) + StackFrames.utf8Length(value)
            }
            record.body?.let { bytes += rawBodyBytes(it) }
            record.error?.message?.let { bytes += StackFrames.utf8Length(it) }
            return bytes
        }

        private fun rawBodyBytes(body: RawBody): Long {
            var bytes = BODY_OVERHEAD_BYTES
            body.contentType?.let { bytes += StackFrames.utf8Length(it) }
            body.encoding?.let { bytes += StackFrames.utf8Length(it) }
            body.bytes?.let { bytes += it.size }
            return bytes
        }
    }
}

/** At most [perSecond] takes per second on average, [burst] at once; [nanoTime] is monotonic. */
internal class TokenBucket(private val perSecond: Int, private val burst: Int, private val nanoTime: () -> Long) {
    private var tokens = burst.toDouble()
    private var lastNanos = nanoTime()

    @Synchronized
    fun tryTake(): Boolean {
        val now = nanoTime()
        tokens = minOf(burst.toDouble(), tokens + (now - lastNanos) * perSecond / NANOS_PER_SECOND)
        lastNanos = now
        if (tokens < 1.0) return false
        tokens -= 1.0
        return true
    }

    private companion object {
        const val NANOS_PER_SECOND = 1_000_000_000.0
    }
}
