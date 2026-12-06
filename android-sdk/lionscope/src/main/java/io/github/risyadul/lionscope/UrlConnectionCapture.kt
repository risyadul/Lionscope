package io.github.risyadul.lionscope

import android.os.Build
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.lang.ref.WeakReference
import java.net.HttpURLConnection
import java.net.URLConnection
import java.util.Locale
import javax.net.ssl.HttpsURLConnection

/** Marker for wrapped Lionscope `HttpURLConnection` / `HttpsURLConnection` instances to prevent double-wrapping. */
internal interface LionscopeUrlConnection {
    /** Finalizes an open response (for `URL.openStream()` error paths where the caller never holds the connection). */
    fun finishIfOpen()
}

/**
 * Automatic `HttpURLConnection` / `HttpsURLConnection` capture backing `io.github.risyadul.lionscope.hooks.UrlHooks`
 * (ADR 0005). Keeps zero OkHttp references and contains all SDK failures so host app calls proceed unchanged.
 */
internal object UrlConnectionCapture {

    /** Wraps [connection] when it is an unwrapped `HttpURLConnection` and network capture is active. */
    @JvmStatic
    fun wrap(connection: URLConnection?): URLConnection? = wrap(connection, NetworkCapture.shared)

    /** Testable entry point allowing an isolated [NetworkCapture] and explicit caller class override. */
    fun wrap(
        connection: URLConnection?,
        capture: NetworkCapture,
        callerClassOverride: String? = null,
    ): URLConnection? {
        if (connection == null || connection !is HttpURLConnection || connection is LionscopeUrlConnection) {
            return connection
        }
        if (!capture.isCapturing()) return connection
        return capture.guarded("url-wrap", connection) {
            val callerClass = callerClassOverride
                ?: NetworkExclusions.findCallerClassName(Thread.currentThread().stackTrace, skipOkHttp = false)
            if (capture.isPackageExcluded(callerClass)) return@guarded connection
            val lib = capture.resolveCallerLibrary(callerClass)
            val exchange = UrlConnectionExchange(connection, capture, lib)
            val wrapper = if (connection is HttpsURLConnection) {
                LionscopeHttpsURLConnection(connection, exchange)
            } else {
                LionscopeHttpURLConnection(connection, exchange)
            }
            exchange.attachWrapper(wrapper)
            wrapper
        }
    }

    /** Called by `UrlHooks.openStream(URL)` when `getInputStream()` throws after receiving a 4xx/5xx HTTP response. */
    @JvmStatic
    fun finishOnOpenStreamFailure(connection: URLConnection?) {
        if (connection !is LionscopeUrlConnection) return
        try {
            connection.finishIfOpen()
        } catch (t: Throwable) {
            if (isFatal(t)) throw t
        }
    }
}

/**
 * Shared recording state machine for both [LionscopeHttpURLConnection] and [LionscopeHttpsURLConnection].
 *
 * Lifecycle:
 * - Pre-connect: records `setRequestProperty` / `addRequestProperty` in order (including headers like `Authorization`
 *   that OpenJDK strips from `getRequestProperties()`).
 * - Request start: on `getOutputStream()`, tees up to [MAX_HTTP_BODY_BYTES] while counting all bytes (supporting
 *   fixed-length and chunked streaming modes without extra buffering) and emits `httpRequest` on `outputStream.close()`
 *   or on the first response-reading call if the stream was never closed. Without an output stream, emits `httpRequest`
 *   immediately on `connect()` / response-reading calls.
 * - Response: captures status, protocol, headers, `headersMs`, and wraps `getInputStream()` / `getErrorStream()` in a
 *   bounded tee stream that finishes once on EOF, exact `Content-Length` read, `close()`, `disconnect()`, or I/O error
 *   (whichever comes first). Bodiless and streaming (101 / SSE) responses finish immediately at headers.
 * - Excluded hosts: record metadata (method, URL, headers, status, timings, body sizes/types, errors, `lib`) with
 *   zero body bytes kept (`text = null`).
 */
internal class UrlConnectionExchange(
    private val delegate: HttpURLConnection,
    private val capture: NetworkCapture,
    private val lib: String?,
) {
    private val lock = Any()
    private val trackedHeaders = ArrayList<Pair<String, String>>()

    private var started = false
    private var requestSent = false
    private var responseHeadersCaptured = false
    private var responseSent = false

    private var recording: NetworkCapture.Recording? = null
    private var spanToken: NetworkCapture.ApiSpanHandle? = null
    private var hostExcluded = false
    private var requestUrl: String = ""
    private var requestMethod: String = "GET"
    private var requestHeadersSnapshot: List<Pair<String, String>> = emptyList()
    private var requestContentType: String? = null
    private var requestContentEncoding: String? = null
    private var requestTee: TeeOutputStream? = null

    private var responseHeadersMs: Double = 0.0
    private var responseHeadersEndNanos: Long = 0L
    private var responseStatus: Int? = null
    private var responseProtocol: String? = null
    private var responseHeaders: List<Pair<String, String>> = emptyList()
    private var responseContentType: String? = null
    private var responseContentEncoding: String? = null
    private var responseContentLength: Long = -1L
    private var responseTap: StreamBodyTap? = null

    @Volatile
    private var wrapperRef: WeakReference<Any>? = null

    private var cachedOutputDelegate: OutputStream? = null
    private var cachedOutputWrapper: OutputStream? = null
    private var cachedInputDelegate: InputStream? = null
    private var cachedInputWrapper: WeakReference<InputStream>? = null
    private var cachedErrorDelegate: InputStream? = null
    private var cachedErrorWrapper: WeakReference<InputStream>? = null

    fun attachWrapper(wrapper: Any) {
        wrapperRef = WeakReference(wrapper)
    }

    internal fun isResponseSent(): Boolean = synchronized(lock) { responseSent }

    internal fun isStartup(): Boolean = synchronized(lock) { recording?.isStartup == true }

    fun onSetRequestProperty(key: String?, value: String?) {
        if (key == null) return
        capture.guarded("request-header", Unit) {
            synchronized(lock) {
                trackedHeaders.removeAll { it.first.equals(key, ignoreCase = true) }
                if (value != null && trackedHeaders.size < MAX_SNAPSHOT_HEADERS) {
                    trackedHeaders.add(key to value)
                }
            }
        }
    }

    fun onAddRequestProperty(key: String?, value: String?) {
        if (key == null || value == null) return
        capture.guarded("request-header", Unit) {
            synchronized(lock) {
                if (trackedHeaders.size < MAX_SNAPSHOT_HEADERS) {
                    trackedHeaders.add(key to value)
                }
            }
        }
    }

    @Throws(IOException::class)
    fun onConnect() {
        val expectsOutput = try {
            delegate.doOutput
        } catch (_: Exception) {
            false
        }
        capture.guarded("connect", Unit) { beginIfNeeded(deferRequestSend = expectsOutput) }
        try {
            delegate.connect()
        } catch (e: IOException) {
            onFailure(e)
            throw e
        } catch (e: RuntimeException) {
            onFailure(e)
            throw e
        }
    }

    @Throws(IOException::class)
    fun onGetOutputStream(): OutputStream {
        val doOutput = try {
            delegate.doOutput
        } catch (_: Exception) {
            true
        }
        // When doOutput is false, HttpURLConnection throws ProtocolException locally without touching the network;
        // let that fail untouched rather than recording a spurious failed POST exchange.
        if (!doOutput) {
            return delegate.outputStream
        }
        capture.guarded("output-stream", Unit) { beginIfNeeded(deferRequestSend = true) }
        val rawOut = try {
            delegate.outputStream
        } catch (e: IOException) {
            onFailure(e)
            throw e
        } catch (e: RuntimeException) {
            onFailure(e)
            throw e
        }
        return capture.guarded("output-stream", rawOut) {
            synchronized(lock) {
                val existing = cachedOutputWrapper
                if (cachedOutputDelegate === rawOut && existing != null) {
                    return@guarded existing
                }
                if (recording == null) return@guarded rawOut
                updateRequestMethodLocked()
                val omission = if (hostExcluded) null else HttpBodies.omission(requestContentType, requestContentEncoding)
                val captureBytes = !hostExcluded && omission == null
                val tee = TeeOutputStream(
                    delegate = rawOut,
                    exchange = this,
                    capture = capture,
                    contentType = requestContentType,
                    encoding = requestContentEncoding,
                    omission = omission,
                    captureBytes = captureBytes,
                )
                requestTee = tee
                cachedOutputDelegate = rawOut
                cachedOutputWrapper = tee
                tee
            }
        }
    }

    @Throws(IOException::class)
    fun onGetResponseCode(): Int {
        capture.guarded("response-code", Unit) {
            beginIfNeeded(deferRequestSend = false)
            sendRequestIfNeeded()
        }
        val code = try {
            delegate.responseCode
        } catch (e: IOException) {
            onFailure(e)
            throw e
        } catch (e: RuntimeException) {
            onFailure(e)
            throw e
        }
        capture.guarded("response-headers", Unit) { captureResponseHeaders(knownStatus = code) }
        return code
    }

    @Throws(IOException::class)
    fun onGetResponseMessage(): String? {
        capture.guarded("response-message", Unit) {
            beginIfNeeded(deferRequestSend = false)
            sendRequestIfNeeded()
        }
        val message = try {
            delegate.responseMessage
        } catch (e: IOException) {
            onFailure(e)
            throw e
        } catch (e: RuntimeException) {
            onFailure(e)
            throw e
        }
        capture.guarded("response-headers", Unit) { captureResponseHeaders(knownStatus = null) }
        return message
    }

    @Throws(IOException::class)
    fun onGetInputStream(): InputStream {
        capture.guarded("input-stream", Unit) {
            beginIfNeeded(deferRequestSend = false)
            sendRequestIfNeeded()
        }
        val rawIn = try {
            delegate.inputStream
        } catch (e: IOException) {
            onInputStreamException(e)
            throw e
        } catch (e: RuntimeException) {
            onInputStreamException(e)
            throw e
        }
        return capture.guarded("input-stream", rawIn) {
            captureResponseHeaders(knownStatus = null, expectStreamImmediately = true)
            wrapResponseStream(rawIn, isErrorStream = false)
        }
    }

    fun onGetErrorStream(): InputStream? {
        val rawErr = delegate.errorStream ?: return null
        return capture.guarded("error-stream", rawErr) {
            beginIfNeeded(deferRequestSend = false)
            sendRequestIfNeeded()
            captureResponseHeaders(knownStatus = null, expectStreamImmediately = true)
            wrapResponseStream(rawErr, isErrorStream = true)
        }
    }

    @Throws(IOException::class)
    fun onGetContent(call: () -> Any?): Any? {
        capture.guarded("content", Unit) {
            beginIfNeeded(deferRequestSend = false)
            sendRequestIfNeeded()
        }
        val content = try {
            call()
        } catch (e: IOException) {
            onInputStreamException(e)
            throw e
        } catch (e: RuntimeException) {
            onInputStreamException(e)
            throw e
        }
        capture.guarded("content", Unit) {
            if (hasReceivedHttpResponse()) {
                captureResponseHeaders(knownStatus = null, expectStreamImmediately = content is InputStream)
            }
        }
        return if (content is InputStream) {
            capture.guarded("content", content) { wrapResponseStream(content, isErrorStream = false) }
        } else {
            capture.guarded("content", Unit) { finishWithoutStreamIfNeeded() }
            content
        }
    }

    fun <T> onHeaderRead(call: () -> T): T {
        capture.guarded("headers", Unit) {
            beginIfNeeded(deferRequestSend = false)
            sendRequestIfNeeded()
        }
        val result = try {
            call()
        } catch (e: RuntimeException) {
            onFailure(e)
            throw e
        }
        capture.guarded("headers", Unit) {
            if (hasReceivedHttpResponse()) {
                captureResponseHeaders(knownStatus = null)
            } else {
                probeHeaderFailure()
            }
        }
        return result
    }

    fun onDisconnect() {
        try {
            delegate.disconnect()
        } finally {
            finishIfOpen(disconnectedBeforeResponse = true)
        }
    }

    /** Finalizes any open exchange (called on `disconnect()` or when `UrlHooks.openStream()` fails after 4xx/5xx). */
    fun finishIfOpen(disconnectedBeforeResponse: Boolean = false) {
        capture.guarded("finish", Unit) {
            val tapToClose: StreamBodyTap?
            val shouldCancelBeforeResponse: Boolean
            val rec: NetworkCapture.Recording?
            val tokenToEnd: NetworkCapture.ApiSpanHandle?
            synchronized(lock) {
                if (!started || responseSent) return@guarded
                tapToClose = responseTap
                shouldCancelBeforeResponse = disconnectedBeforeResponse && !responseHeadersCaptured
                rec = recording
                tokenToEnd = if (shouldCancelBeforeResponse) spanToken.also { spanToken = null } else null
                if (shouldCancelBeforeResponse) responseSent = true
            }
            if (tapToClose != null) {
                sendRequestIfNeeded()
                tapToClose.onClose()
                return@guarded
            }
            if (shouldCancelBeforeResponse && rec != null) {
                capture.untrackPendingExchange(this)
                sendRequestIfNeeded()
                val durationMs = capture.elapsedMs(rec)
                capture.endApiSpan(tokenToEnd)
                capture.sendResponse(
                    rec,
                    HttpResponseRecord(
                        id = rec.id,
                        ts = rec.ts + Math.round(durationMs),
                        status = null,
                        protocol = null,
                        headers = emptyList(),
                        body = null,
                        headersMs = null,
                        durationMs = durationMs,
                        error = HttpFailure(HttpFailureKind.CANCELED, "Disconnected before response"),
                    ),
                )
                return@guarded
            }
            finishWithoutStreamIfNeeded()
        }
    }

    /**
     * Finalizes an exchange that was garbage-collected, evicted past the pending cap, or still open when the
     * profiling session ended, ensuring neither the HTTP record nor its `api` span leaks.
     */
    internal fun finishAbandoned() {
        capture.guarded("abandon", Unit) {
            val tapToFinish: StreamBodyTap?
            val rec: NetworkCapture.Recording?
            val tokenToEnd: NetworkCapture.ApiSpanHandle?
            synchronized(lock) {
                if (!started || responseSent) return@guarded
                if (responseHeadersCaptured && responseTap != null) {
                    tapToFinish = responseTap
                    rec = null
                    tokenToEnd = null
                } else {
                    tapToFinish = null
                    rec = recording
                    tokenToEnd = spanToken
                    spanToken = null
                    responseSent = true
                }
            }
            if (tapToFinish != null) {
                sendRequestIfNeeded()
                if (tapToFinish.isStreamOpened()) {
                    tapToFinish.finishAbandonedOpenedStream()
                } else {
                    tapToFinish.finishAtHeaders()
                }
                return@guarded
            }
            capture.endApiSpan(tokenToEnd)
            if (rec != null) {
                sendRequestIfNeeded()
                val durationMs = capture.elapsedMs(rec)
                capture.sendResponse(
                    rec,
                    HttpResponseRecord(
                        id = rec.id,
                        ts = rec.ts + Math.round(durationMs),
                        status = null,
                        protocol = null,
                        headers = emptyList(),
                        body = null,
                        headersMs = null,
                        durationMs = durationMs,
                        error = HttpFailure(HttpFailureKind.CANCELED, "Abandoned before response"),
                    ),
                )
            }
        }
    }

    /**
     * Finalizes a still-reachable headers-only exchange whose response stream was never opened before the idle
     * timeout elapsed. If a stream opened concurrently, leaves it running untouched.
     */
    internal fun finishHeadersIdleTimeout() {
        capture.guarded("idle-timeout", Unit) {
            val tapToFinish: StreamBodyTap? = synchronized(lock) {
                if (!started || responseSent || !responseHeadersCaptured) return@guarded
                val tap = responseTap ?: return@guarded
                if (tap.isStreamOpened()) null else tap
            }
            if (tapToFinish != null) {
                sendRequestIfNeeded()
                tapToFinish.finishAtHeaders()
            }
        }
    }

    /** Sends `httpRequest` exactly once, including any request body bytes captured by [TeeOutputStream]. */
    fun sendRequestIfNeeded() {
        val record: HttpRequestRecord
        val rec: NetworkCapture.Recording
        synchronized(lock) {
            if (requestSent) return
            rec = recording ?: return
            requestSent = true
            updateRequestMethodLocked()
            val body = requestTee?.toRawBody()
            record = HttpRequestRecord(
                id = rec.id,
                ts = rec.ts,
                method = requestMethod,
                url = requestUrl,
                headers = requestHeadersSnapshot,
                body = body,
                mockId = null,
                dropped = if (rec.isStartup) 0 else capture.takeDropped(),
                lib = lib,
                startup = rec.isStartup,
            )
        }
        capture.sendRequest(rec, record)
    }

    internal fun onFailure(e: Throwable) {
        capture.guarded("failure", Unit) {
            beginIfNeeded(deferRequestSend = false)
            sendRequestIfNeeded()
            val rec: NetworkCapture.Recording
            val tokenToEnd: NetworkCapture.ApiSpanHandle?
            synchronized(lock) {
                if (responseSent) return@guarded
                rec = recording ?: return@guarded
                responseSent = true
                tokenToEnd = spanToken
                spanToken = null
            }
            val durationMs = capture.elapsedMs(rec)
            capture.untrackPendingExchange(this)
            capture.endApiSpan(tokenToEnd)
            capture.sendResponse(
                rec,
                HttpResponseRecord(
                    id = rec.id,
                    ts = rec.ts + Math.round(durationMs),
                    status = null,
                    protocol = null,
                    headers = emptyList(),
                    body = null,
                    headersMs = null,
                    durationMs = durationMs,
                    error = HttpFailures.failureOf(e, canceled = false),
                ),
            )
        }
    }

    internal fun completeResponse(record: HttpResponseRecord, endNsOverride: Long? = null) {
        val rec: NetworkCapture.Recording
        val tokenToEnd: NetworkCapture.ApiSpanHandle?
        synchronized(lock) {
            if (responseSent) return
            rec = recording ?: return
            responseSent = true
            tokenToEnd = spanToken
            spanToken = null
        }
        capture.untrackPendingExchange(this)
        capture.endApiSpan(tokenToEnd, endNsOverride)
        capture.sendResponse(rec, record)
    }

    private fun beginIfNeeded(deferRequestSend: Boolean) {
        var shouldSendImmediately = false
        var shouldTrack = false
        synchronized(lock) {
            if (started) return
            started = true
            requestUrl = try {
                delegate.url?.toString() ?: ""
            } catch (_: Exception) {
                ""
            }
            val rawMethod = try {
                delegate.requestMethod ?: "GET"
            } catch (_: Exception) {
                "GET"
            }
            requestMethod = if (deferRequestSend && rawMethod == "GET") "POST" else rawMethod
            hostExcluded = capture.isHostExcluded(
                try {
                    delegate.url?.host
                } catch (_: Exception) {
                    null
                },
            )
            requestHeadersSnapshot = snapshotRequestHeadersLocked()
            requestContentType = headerValue(requestHeadersSnapshot, CONTENT_TYPE)
            requestContentEncoding = HttpBodies.encoding(headerValue(requestHeadersSnapshot, CONTENT_ENCODING))
            val rec = capture.begin()
            recording = rec
            if (rec != null) {
                spanToken = capture.beginApiSpan(rec, requestMethod, requestUrl, lib)
                shouldTrack = true
                shouldSendImmediately = !deferRequestSend
            }
        }
        if (shouldTrack) {
            capture.trackPendingExchange(this, wrapperRef?.get())
        }
        if (shouldSendImmediately) {
            sendRequestIfNeeded()
        }
    }

    private fun updateRequestMethodLocked() {
        val latest = try {
            delegate.requestMethod
        } catch (_: Exception) {
            null
        }
        if (!latest.isNullOrEmpty()) {
            requestMethod = latest
        }
    }

    private fun onInputStreamException(e: Throwable) {
        capture.guarded("response-error", Unit) {
            if (hasReceivedHttpResponse()) {
                captureResponseHeaders(knownStatus = null)
            } else {
                onFailure(e)
            }
        }
    }

    private fun hasReceivedHttpResponse(): Boolean {
        synchronized(lock) {
            if (responseHeadersCaptured) return true
        }
        return try {
            delegate.getHeaderField(0) != null
        } catch (_: Exception) {
            false
        }
    }

    private fun probeHeaderFailure() {
        val alreadyDone = synchronized(lock) { responseSent || responseHeadersCaptured || recording == null }
        if (alreadyDone) return
        val code = try {
            delegate.responseCode
        } catch (e: IOException) {
            onFailure(e)
            return
        } catch (e: RuntimeException) {
            onFailure(e)
            return
        }
        if (code >= 100) {
            captureResponseHeaders(knownStatus = code)
        } else {
            onFailure(IOException("No HTTP response received"))
        }
    }

    private fun captureResponseHeaders(knownStatus: Int?, expectStreamImmediately: Boolean = false) {
        var immediateResponse: HttpResponseRecord? = null
        var headersPendingStream = false
        synchronized(lock) {
            if (responseHeadersCaptured) return
            val rec = recording ?: return
            responseHeadersCaptured = true
            responseHeadersEndNanos = capture.nowNanos()
            responseHeadersMs = capture.elapsedMs(rec)
            val finalHost = try {
                delegate.url?.host
            } catch (_: Exception) {
                null
            }
            val responseHostExcluded = hostExcluded || capture.isHostExcluded(finalHost)
            val statusLine = try {
                delegate.getHeaderField(0)
            } catch (_: Exception) {
                null
            }
            val status = knownStatus?.takeIf { it >= 100 }
                ?: parseStatusFromLine(statusLine)
                ?: try {
                    delegate.responseCode.takeIf { it >= 100 }
                } catch (_: Exception) {
                    null
                }
            responseStatus = status
            responseHeaders = snapshotResponseHeaders(delegate)
            responseProtocol = parseProtocol(statusLine, responseHeaders)
            responseContentType = headerValue(responseHeaders, CONTENT_TYPE)
                ?: try {
                    delegate.contentType
                } catch (_: Exception) {
                    null
                }
            responseContentEncoding = HttpBodies.encoding(
                headerValue(responseHeaders, CONTENT_ENCODING)
                    ?: try {
                        delegate.contentEncoding
                    } catch (_: Exception) {
                        null
                    },
            )
            responseContentLength = readContentLengthLong(delegate, responseHeaders)

            val streaming = status == SWITCHING_PROTOCOLS || HttpBodies.isEventStream(responseContentType)
            if (streaming) {
                immediateResponse = HttpResponseRecord(
                    id = rec.id,
                    ts = rec.ts + Math.round(responseHeadersMs),
                    status = status,
                    protocol = responseProtocol,
                    headers = responseHeaders,
                    body = RawBody(
                        responseContentLength.takeIf { it >= 0 },
                        responseContentType,
                        null,
                        false,
                        HttpBodyOmission.STREAMING,
                    ),
                    headersMs = responseHeadersMs,
                    durationMs = responseHeadersMs,
                    error = null,
                )
            } else {
                val bodiless = requestMethod == HEAD || status == NO_CONTENT || status == NOT_MODIFIED ||
                    (status != null && status in INFORMATIONAL) || responseContentLength == 0L
                if (bodiless) {
                    immediateResponse = HttpResponseRecord(
                        id = rec.id,
                        ts = rec.ts + Math.round(responseHeadersMs),
                        status = status,
                        protocol = responseProtocol,
                        headers = responseHeaders,
                        body = RawBody(0, responseContentType, null, false, null),
                        headersMs = responseHeadersMs,
                        durationMs = responseHeadersMs,
                        error = null,
                    )
                } else {
                    responseTap = StreamBodyTap(
                        exchange = this,
                        capture = capture,
                        recording = rec,
                        status = status,
                        protocol = responseProtocol,
                        headers = responseHeaders,
                        headersMs = responseHeadersMs,
                        headersEndNanos = responseHeadersEndNanos,
                        contentType = responseContentType,
                        encoding = responseContentEncoding,
                        contentLength = responseContentLength,
                        captureBody = !responseHostExcluded,
                    )
                    headersPendingStream = !expectStreamImmediately
                }
            }
        }
        val immediate = immediateResponse
        if (immediate != null) {
            completeResponse(immediate, endNsOverride = responseHeadersEndNanos)
        } else if (headersPendingStream) {
            capture.markPendingHeadersRead(this)
        }
    }

    private fun finishWithoutStreamIfNeeded() {
        val tap: StreamBodyTap? = synchronized(lock) {
            if (!responseHeadersCaptured || responseSent) null else responseTap
        }
        tap?.onClose()
    }

    private fun wrapResponseStream(raw: InputStream, isErrorStream: Boolean): InputStream {
        val wrapped: InputStream
        synchronized(lock) {
            if (isErrorStream) {
                val existing = cachedErrorWrapper?.get()
                if (cachedErrorDelegate === raw && existing != null) return existing
            } else {
                val existing = cachedInputWrapper?.get()
                if (cachedInputDelegate === raw && existing != null) return existing
            }
            if (responseSent || recording == null) return raw
            val tap = responseTap ?: return raw
            tap.markStreamOpened()
            wrapped = TeeInputStream(raw, tap)
            if (isErrorStream) {
                cachedErrorDelegate = raw
                cachedErrorWrapper = WeakReference(wrapped)
            } else {
                cachedInputDelegate = raw
                cachedInputWrapper = WeakReference(wrapped)
            }
        }
        capture.markPendingStreamOpened(this, wrapped)
        return wrapped
    }

    private fun snapshotRequestHeadersLocked(): List<Pair<String, String>> {
        val out = ArrayList<Pair<String, String>>(trackedHeaders.size)
        val seenNames = HashSet<String>(trackedHeaders.size)
        for ((name, value) in trackedHeaders) {
            if (out.size >= MAX_SNAPSHOT_HEADERS) break
            out.add(name to value)
            seenNames.add(name.lowercase(Locale.ROOT))
        }
        val delegateProps = try {
            delegate.requestProperties
        } catch (_: Exception) {
            null
        }
        if (delegateProps != null) {
            for ((name, values) in delegateProps) {
                if (name.isNullOrEmpty() || values == null) continue
                if (name.lowercase(Locale.ROOT) in seenNames) continue
                for (value in values) {
                    if (out.size >= MAX_SNAPSHOT_HEADERS) break
                    if (value != null) out.add(name to value)
                }
            }
        }
        return out
    }

    companion object {
        private const val SWITCHING_PROTOCOLS = 101
        private const val NO_CONTENT = 204
        private const val NOT_MODIFIED = 304
        private val INFORMATIONAL = 100..199
        private const val HEAD = "HEAD"
        private const val CONTENT_TYPE = "Content-Type"
        private const val CONTENT_ENCODING = "Content-Encoding"
        private const val CONTENT_LENGTH = "Content-Length"
        private const val ANDROID_PROTOCOL_HEADER = "X-Android-Selected-Protocol"
        private const val MAX_SNAPSHOT_HEADERS = 2 * MAX_HTTP_HEADERS
        private val PROTOCOL_PATTERN = Regex("[a-z0-9_./-]{1,32}")

        internal fun headerValue(headers: List<Pair<String, String>>, name: String): String? =
            headers.firstOrNull { it.first.equals(name, ignoreCase = true) }?.second

        internal fun snapshotResponseHeaders(connection: HttpURLConnection): List<Pair<String, String>> {
            val out = ArrayList<Pair<String, String>>()
            var i = 0
            while (out.size < MAX_SNAPSHOT_HEADERS && i <= MAX_SNAPSHOT_HEADERS + 8) {
                val key = try {
                    connection.getHeaderFieldKey(i)
                } catch (_: Exception) {
                    break
                }
                val value = try {
                    connection.getHeaderField(i)
                } catch (_: Exception) {
                    break
                }
                if (key == null && value == null) break
                if (!key.isNullOrEmpty() && value != null) {
                    out.add(key to value)
                }
                i++
            }
            if (out.isNotEmpty()) return out
            val map = try {
                connection.headerFields
            } catch (_: Exception) {
                return emptyList()
            } ?: return emptyList()
            for ((key, values) in map) {
                if (key.isNullOrEmpty() || values == null) continue
                for (value in values) {
                    if (out.size >= MAX_SNAPSHOT_HEADERS) break
                    if (value != null) out.add(key to value)
                }
            }
            return out
        }

        internal fun parseStatusFromLine(statusLine: String?): Int? {
            if (statusLine.isNullOrBlank()) return null
            val firstSpace = statusLine.indexOf(' ')
            if (firstSpace < 0) return null
            var start = firstSpace + 1
            while (start < statusLine.length && statusLine[start] == ' ') start++
            var end = start
            while (end < statusLine.length && statusLine[end] in '0'..'9') end++
            if (end - start != 3) return null
            return statusLine.substring(start, end).toIntOrNull()?.takeIf { it in 100..999 }
        }

        internal fun parseProtocol(statusLine: String?, headers: List<Pair<String, String>>): String? {
            headerValue(headers, ANDROID_PROTOCOL_HEADER)?.trim()?.lowercase(Locale.ROOT)?.let { selected ->
                if (PROTOCOL_PATTERN.matches(selected)) return selected
            }
            if (statusLine.isNullOrBlank()) return null
            val token = statusLine.substringBefore(' ').trim().lowercase(Locale.ROOT)
            if (token.startsWith("http/") && PROTOCOL_PATTERN.matches(token)) return token
            return null
        }

        internal fun readContentLengthLong(
            connection: HttpURLConnection,
            headers: List<Pair<String, String>>,
        ): Long {
            val fromHeader = headerValue(headers, CONTENT_LENGTH)?.trim()?.toLongOrNull()
            if (fromHeader != null && fromHeader >= 0L) return fromHeader
            return try {
                if (Build.VERSION.SDK_INT == 0 || Build.VERSION.SDK_INT >= 24) {
                    connection.contentLengthLong
                } else {
                    connection.contentLength.toLong()
                }
            } catch (_: Exception) {
                -1L
            }
        }
    }
}
