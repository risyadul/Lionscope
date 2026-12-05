package io.github.risyadul.lionscope

import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Bounded tee `OutputStream`: forwards every byte directly to [delegate] (preserving fixed-length and chunked
 * streaming modes without buffering the whole upload) while copying at most [MAX_HTTP_BODY_BYTES] and counting all
 * bytes written.
 */
internal class TeeOutputStream(
    private val delegate: OutputStream,
    private val exchange: UrlConnectionExchange,
    private val capture: NetworkCapture,
    private val contentType: String?,
    private val encoding: String?,
    private val omission: HttpBodyOmission?,
    private val captureBytes: Boolean,
) : OutputStream() {
    private val kept = ByteArrayOutputStream()
    private var total = 0L

    @Throws(IOException::class)
    override fun write(b: Int) {
        try {
            delegate.write(b)
        } catch (e: IOException) {
            exchange.onFailure(e)
            throw e
        } catch (e: RuntimeException) {
            exchange.onFailure(e)
            throw e
        }
        capture.guarded("request-body", Unit) {
            synchronized(this) {
                total++
                if (captureBytes && kept.size() < MAX_HTTP_BODY_BYTES) {
                    kept.write(b)
                }
            }
        }
    }

    @Throws(IOException::class)
    override fun write(b: ByteArray) {
        write(b, 0, b.size)
    }

    @Throws(IOException::class)
    override fun write(b: ByteArray, off: Int, len: Int) {
        try {
            delegate.write(b, off, len)
        } catch (e: IOException) {
            exchange.onFailure(e)
            throw e
        } catch (e: RuntimeException) {
            exchange.onFailure(e)
            throw e
        }
        if (len <= 0) return
        capture.guarded("request-body", Unit) {
            synchronized(this) {
                total += len
                if (captureBytes) {
                    val room = MAX_HTTP_BODY_BYTES - kept.size()
                    if (room > 0) kept.write(b, off, minOf(len, room))
                }
            }
        }
    }

    @Throws(IOException::class)
    override fun flush() {
        try {
            delegate.flush()
        } catch (e: IOException) {
            exchange.onFailure(e)
            throw e
        } catch (e: RuntimeException) {
            exchange.onFailure(e)
            throw e
        }
    }

    @Throws(IOException::class)
    override fun close() {
        try {
            delegate.close()
        } catch (e: IOException) {
            exchange.onFailure(e)
            throw e
        } catch (e: RuntimeException) {
            exchange.onFailure(e)
            throw e
        } finally {
            capture.guarded("request-close", Unit) { exchange.sendRequestIfNeeded() }
        }
    }

    @Synchronized
    fun toRawBody(): RawBody {
        val bytes = if (captureBytes) kept.toByteArray() else null
        val cut = bytes != null && total > bytes.size
        return RawBody(total, contentType, bytes, cut, omission, encoding)
    }
}

/**
 * Bounded tee `InputStream`: forwards every read unchanged to [delegate], notifies [tap] of bytes/EOF/close/errors,
 * and never alters delegate exceptions.
 */
internal class TeeInputStream(
    private val delegate: InputStream,
    private val tap: StreamBodyTap,
) : InputStream() {

    @Throws(IOException::class)
    override fun read(): Int {
        val value = try {
            delegate.read()
        } catch (e: IOException) {
            tap.onError(e)
            throw e
        } catch (e: RuntimeException) {
            tap.onError(e)
            throw e
        }
        if (value == -1) tap.onEof() else tap.onByte(value)
        return value
    }

    @Throws(IOException::class)
    override fun read(b: ByteArray): Int = read(b, 0, b.size)

    @Throws(IOException::class)
    override fun read(b: ByteArray, off: Int, len: Int): Int {
        val read = try {
            delegate.read(b, off, len)
        } catch (e: IOException) {
            tap.onError(e)
            throw e
        } catch (e: RuntimeException) {
            tap.onError(e)
            throw e
        }
        if (read == -1) {
            tap.onEof()
        } else if (read > 0) {
            tap.onBytes(b, off, read)
        }
        return read
    }

    @Throws(IOException::class)
    override fun skip(n: Long): Long {
        val skipped = try {
            delegate.skip(n)
        } catch (e: IOException) {
            tap.onError(e)
            throw e
        } catch (e: RuntimeException) {
            tap.onError(e)
            throw e
        }
        if (skipped > 0) tap.onSkip(skipped)
        return skipped
    }

    @Throws(IOException::class)
    override fun available(): Int = delegate.available()

    override fun mark(readlimit: Int) {
        delegate.mark(readlimit)
        tap.onMark()
    }

    @Throws(IOException::class)
    override fun reset() {
        delegate.reset()
        tap.onReset()
    }

    override fun markSupported(): Boolean = delegate.markSupported()

    @Throws(IOException::class)
    override fun close() {
        try {
            delegate.close()
        } finally {
            tap.onClose()
        }
    }
}

/**
 * Copies up to [MAX_HTTP_BODY_BYTES] of a response body (text types only, unless excluded by host) and counts every
 * byte read. Emits `httpResponse` at most once: on EOF, exact `contentLength` reached, `close()`, `disconnect()`,
 * cap eviction / GC / session end, or read failure — whichever comes first.
 */
internal class StreamBodyTap(
    private val exchange: UrlConnectionExchange,
    private val capture: NetworkCapture,
    private val recording: NetworkCapture.Recording,
    private val status: Int?,
    private val protocol: String?,
    private val headers: List<Pair<String, String>>,
    private val headersMs: Double,
    private val headersEndNanos: Long,
    private val contentType: String?,
    private val encoding: String?,
    private val contentLength: Long,
    private val captureBody: Boolean,
) {
    private val omission = if (captureBody) HttpBodies.omission(contentType, encoding) else null
    private val kept = ByteArrayOutputStream()
    private val finished = AtomicBoolean(false)

    private var readPosition = 0L
    private var markPosition = -1L
    private var total = 0L
    private var skippedOrReset = false
    private var streamOpened = false
    private var lastActivityNanos: Long = headersEndNanos

    @Synchronized
    fun markStreamOpened() {
        streamOpened = true
        lastActivityNanos = capture.nowNanos().coerceAtLeast(headersEndNanos)
    }

    @Synchronized
    fun isStreamOpened(): Boolean = streamOpened

    fun onByte(value: Int) {
        var reachedContentLength = false
        capture.guarded("response-body", Unit) {
            synchronized(this) {
                lastActivityNanos = capture.nowNanos().coerceAtLeast(lastActivityNanos)
                readPosition++
                if (readPosition > total) total = readPosition
                if (captureBody && omission == null && !skippedOrReset && kept.size() < MAX_HTTP_BODY_BYTES) {
                    kept.write(value)
                }
                reachedContentLength = !skippedOrReset && contentLength > 0L && readPosition >= contentLength
            }
        }
        if (reachedContentLength) finish(atEof = true, error = null)
    }

    fun onBytes(buf: ByteArray, off: Int, len: Int) {
        var reachedContentLength = false
        capture.guarded("response-body", Unit) {
            synchronized(this) {
                lastActivityNanos = capture.nowNanos().coerceAtLeast(lastActivityNanos)
                readPosition += len
                if (readPosition > total) total = readPosition
                if (captureBody && omission == null && !skippedOrReset) {
                    val room = MAX_HTTP_BODY_BYTES - kept.size()
                    if (room > 0) kept.write(buf, off, minOf(len, room))
                }
                reachedContentLength = !skippedOrReset && contentLength > 0L && readPosition >= contentLength
            }
        }
        if (reachedContentLength) finish(atEof = true, error = null)
    }

    fun onSkip(count: Long) {
        var reachedContentLength = false
        capture.guarded("response-body", Unit) {
            synchronized(this) {
                lastActivityNanos = capture.nowNanos().coerceAtLeast(lastActivityNanos)
                skippedOrReset = true
                readPosition += count
                if (readPosition > total) total = readPosition
                reachedContentLength = contentLength > 0L && readPosition >= contentLength
            }
        }
        if (reachedContentLength) finish(atEof = true, error = null)
    }

    fun onMark() {
        capture.guarded("response-body", Unit) {
            synchronized(this) {
                markPosition = readPosition
            }
        }
    }

    fun onReset() {
        capture.guarded("response-body", Unit) {
            synchronized(this) {
                skippedOrReset = true
                if (markPosition >= 0L) {
                    readPosition = markPosition
                }
            }
        }
    }

    fun onEof() {
        finish(atEof = true, error = null)
    }

    fun onClose() {
        finish(atEof = false, error = null)
    }

    fun finishAtHeaders() {
        finish(atEof = false, error = null, durationMsOverride = headersMs, endNsOverride = headersEndNanos)
    }

    /** Finalizes an abandoned/evicted opened stream using the timestamp of its last read (not reap time). */
    fun finishAbandonedOpenedStream() {
        val endNs = synchronized(this) { lastActivityNanos }
        val durationMs = ((endNs - recording.startNanos).coerceAtLeast(0L)) / NANOS_PER_MS
        finish(atEof = false, error = null, durationMsOverride = durationMs, endNsOverride = endNs)
    }

    fun onError(e: Throwable) {
        finish(atEof = false, error = e)
    }

    private fun finish(
        atEof: Boolean,
        error: Throwable?,
        durationMsOverride: Double? = null,
        endNsOverride: Long? = null,
    ) {
        if (!finished.compareAndSet(false, true)) return
        capture.guarded("response-body", Unit) {
            val durationMs = durationMsOverride ?: capture.elapsedMs(recording)
            val raw = synchronized(this) {
                val complete = atEof || (!skippedOrReset && contentLength >= 0L && readPosition >= contentLength)
                val shouldKeepBytes = captureBody && omission == null && (streamOpened || total > 0L)
                val bytes = if (shouldKeepBytes) kept.toByteArray() else null
                if (complete) {
                    val cut = bytes != null && (skippedOrReset || total > bytes.size)
                    RawBody(total, contentType, bytes, cut, omission, encoding)
                } else {
                    RawBody(contentLength.takeIf { it >= 0L }, contentType, bytes, bytes != null, omission, encoding)
                }
            }
            exchange.completeResponse(
                HttpResponseRecord(
                    id = recording.id,
                    ts = recording.ts + Math.round(durationMs),
                    status = status,
                    protocol = protocol,
                    headers = headers,
                    body = raw,
                    headersMs = headersMs,
                    durationMs = durationMs,
                    error = error?.let { HttpFailures.failureOf(it, canceled = false) },
                ),
                endNsOverride = endNsOverride,
            )
        }
    }

    private companion object {
        const val NANOS_PER_MS = 1_000_000.0
    }
}
