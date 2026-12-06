package io.github.risyadul.lionscope

import android.util.Log
import io.github.risyadul.lionscope.probe.SemanticSpanRecorder
import io.github.risyadul.lionscope.probe.TimelineRecorder
import java.net.URI
import java.util.Collections
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

/**
 * The network inspector's state, without any OkHttp type (the interceptor in [LionscopeOkHttpInterceptor] feeds it):
 * whether capture is on, the rate cap, exchange ids, and the active mock rules.
 *
 * Active only while the link is a welcomed profiling session at v7 whose welcome carried a valid link proof
 * ([LinkPort.isServerVerified]; [isActive], one volatile read for the interceptor's fast path). Mock rules arrive from the server per session and are cleared whenever the session
 * starts or ends. Everything here is called from app threads (the interceptor) or the link threads, never blocks
 * and never throws into callers.
 */
internal class NetworkCapture(
    private val nanoTime: () -> Long = System::nanoTime,
    private val clock: () -> Long = System::currentTimeMillis,
    private val log: (priority: Int, message: String) -> Unit = { priority, message -> Log.println(priority, LOG_TAG, message) },
    private val excludedHostsProvider: () -> Set<String> = NetworkExclusions::buildExcludedHosts,
    private val excludedPackagesProvider: () -> Set<String> = NetworkExclusions::buildExcludedPackages,
    private val libraryResolver: (String?) -> String? = NetworkExclusions::resolveLibraryForClass,
    private val semanticSpansProvider: () -> SemanticSpanRecorder? = { TimelineRecorder.shared.semanticSpans },
    maxPendingUrlExchanges: Int = PendingUrlExchanges.DEFAULT_MAX_PENDING,
    idleHeadersTimeoutMs: Long = PendingUrlExchanges.DEFAULT_IDLE_HEADERS_TIMEOUT_MS,
    private val onRawRequest: ((HttpRequestRecord) -> Unit)? = null,
    private val onRawResponse: ((HttpResponseRecord) -> Unit)? = null,
) {
    /** True while exchanges are recorded and mocks apply. */
    @Volatile
    var isActive = false
        private set

    /** True while active on a negotiated Protocol 16 link (gates request-time `lib` attribution). */
    @Volatile
    var isProtocol16 = false
        private set

    /** The active rule set, in the server's precedence order (immutable; replaced as a whole). */
    @Volatile
    var mocks: List<MockRule> = emptyList()
        private set

    @Volatile
    private var link: LinkPort? = null

    /** Bumped on every session change, so a record started in one session is never sent on the next one. */
    @Volatile
    private var generation = 0

    private val lock = Any()
    private val assembler = MockSetAssembler()
    private val nextId = AtomicInteger(0)
    private val dropped = AtomicInteger(0)
    private val bucket = TokenBucket(HTTP_EXCHANGES_PER_SECOND, HTTP_EXCHANGE_BURST, nanoTime)
    // ConcurrentHashMap.newKeySet is API 24.
    private class NormalizedSetCache(val raw: Set<String>, val normalized: Set<String>)

    private val loggedFailures: MutableSet<String> = Collections.newSetFromMap(ConcurrentHashMap())
    private val loggedNotices: MutableSet<String> = Collections.newSetFromMap(ConcurrentHashMap())
    private val openApiSpans: MutableSet<ApiSpanHandle> = Collections.newSetFromMap(ConcurrentHashMap())
    private val pendingUrlExchanges = PendingUrlExchanges(
        maxPending = maxPendingUrlExchanges,
        idleHeadersTimeoutMs = idleHeadersTimeoutMs,
        nanoTime = nanoTime,
    )

    @Volatile
    private var cachedHosts: NormalizedSetCache? = null

    @Volatile
    private var cachedPackages: NormalizedSetCache? = null

    /** Follows [link]'s sessions and mock rule sets; called once, before the link starts. */
    fun attach(link: LinkPort) {
        this.link = link
        link.addSessionListener { active -> onSession(link, active) }
        link.addMocksListener(::onMocksMessage)
    }

    /**
     * Starts recording an exchange: null when capture is off or over the rate cap (then counted and reported as
     * `dropped` with the next recorded request).
     */
    fun begin(): Recording? {
        if (!isActive) return null
        if (!bucket.tryTake()) {
            if (dropped.get() < MAX_HTTP_DROPPED) dropped.incrementAndGet()
            return null
        }
        return Recording(nextExchangeId(), clock(), nanoTime(), generation)
    }

    /** The `dropped` count for the next `httpRequest`, reset by the call. */
    fun takeDropped(): Int = dropped.getAndSet(0).coerceIn(0, MAX_HTTP_DROPPED)

    fun nowNanos(): Long = nanoTime()

    fun elapsedMs(recording: Recording): Double = (nanoTime() - recording.startNanos) / NANOS_PER_MS

    fun sendRequest(recording: Recording, record: HttpRequestRecord) {
        val link = linkFor(recording) ?: return
        onRawRequest?.invoke(record)
        val originalValues = DeviceLink.speaks(link.negotiatedVersion, DEVICE_PROTOCOL_V14)
        val protocol16 = DeviceLink.speaks(link.negotiatedVersion, DEVICE_PROTOCOL_V16)
        link.sendV7(record.sizeHint()) {
            HttpMessages.httpRequest(record, originalValues = originalValues, protocol16 = protocol16)
        }
    }

    fun sendResponse(recording: Recording, record: HttpResponseRecord) {
        val link = linkFor(recording) ?: return
        onRawResponse?.invoke(record)
        val originalValues = DeviceLink.speaks(link.negotiatedVersion, DEVICE_PROTOCOL_V14)
        link.sendV7(record.sizeHint()) { HttpMessages.httpResponse(record, originalValues = originalValues) }
    }

    /** True when [host] is configured under `lionscope { network { excludeHosts(...) } }` (metadata only, no bodies). */
    fun isHostExcluded(host: String?): Boolean {
        val hosts = normalizedExcludedHosts()
        return hosts.isNotEmpty() && NetworkExclusions.isHostExcluded(host, hosts)
    }

    /** True when [className] is configured under `lionscope { network { excludePackages(...) } }` (not hooked). */
    fun isPackageExcluded(className: String?): Boolean {
        val packages = normalizedExcludedPackages()
        return packages.isNotEmpty() && NetworkExclusions.isPackageExcluded(className, packages)
    }

    private fun normalizedExcludedHosts(): Set<String> {
        val raw = excludedHostsProvider()
        if (raw.isEmpty()) return emptySet()
        val cached = cachedHosts
        if (cached != null && cached.raw === raw) return cached.normalized
        val normalized = NetworkExclusions.normalizeHostPatterns(raw)
        cachedHosts = NormalizedSetCache(raw, normalized)
        return normalized
    }

    private fun normalizedExcludedPackages(): Set<String> {
        val raw = excludedPackagesProvider()
        if (raw.isEmpty()) return emptySet()
        val cached = cachedPackages
        if (cached != null && cached.raw === raw) return cached.normalized
        val normalized = NetworkExclusions.normalizePackagePrefixes(raw)
        cachedPackages = NormalizedSetCache(raw, normalized)
        return normalized
    }

    internal fun trackPendingExchange(exchange: UrlConnectionExchange, wrapper: Any?) {
        pendingUrlExchanges.track(exchange, wrapper)
    }

    internal fun markPendingHeadersRead(exchange: UrlConnectionExchange) {
        pendingUrlExchanges.onHeadersRead(exchange)
    }

    internal fun markPendingStreamOpened(exchange: UrlConnectionExchange, stream: Any) {
        pendingUrlExchanges.onStreamOpened(exchange, stream)
    }

    internal fun untrackPendingExchange(exchange: UrlConnectionExchange) {
        pendingUrlExchanges.untrack(exchange)
    }

    internal fun pendingUrlExchangeCount(): Int = pendingUrlExchanges.pendingCount()

    internal fun reapPendingUrlExchanges() = pendingUrlExchanges.reapCollected()

    internal fun closePendingReaper() = pendingUrlExchanges.close()

    /** Resolves the third-party library coordinate owning [className], or null when app-owned or unknown. */
    fun resolveCallerLibrary(className: String?): String? = libraryResolver(className)

    /**
     * Begins an async `api` semantic span bound to [recording] (sharing [Recording.startNanos] and
     * [Recording.generation]). Returns null when timeline recording is off or when the recording does not belong to
     * an active Protocol 16 session.
     */
    fun beginApiSpan(recording: Recording, method: String, url: String, lib: String?): ApiSpanHandle? {
        val eligible = synchronized(lock) { isActive && isProtocol16 && recording.generation == generation }
        if (!eligible) return null
        val recorder = semanticSpansProvider() ?: return null
        val token = recorder.beginSpan(
            kind = SpanKind.API,
            name = apiSpanName(method, url),
            lib = lib,
            async = true,
            httpRef = recording.id,
            startNsOverride = recording.startNanos,
            startupOverride = false,
        ) ?: return null
        val handle = ApiSpanHandle(token, recording.generation)
        if (openApiSpans.size < MAX_OPEN_API_SPANS) {
            openApiSpans.add(handle)
        }
        // Re-check generation after registering so a concurrent onSession cannot miss cancelling this handle.
        val stillSameSession = synchronized(lock) { isActive && isProtocol16 && recording.generation == generation }
        if (!stillSameSession) {
            openApiSpans.remove(handle)
            handle.takeToken()?.let { recorder.cancelSpan(it) }
            return null
        }
        return handle
    }

    /**
     * Begins an async `api` semantic span without a live session [Recording] (e.g. startup buffering before a
     * session connects). Returns null when timeline recording is off or when active on a link below Protocol 16.
     */
    fun beginApiSpan(
        method: String,
        url: String,
        lib: String?,
        httpRef: Int,
        startNsOverride: Long? = null,
    ): ApiSpanHandle? {
        val blockedByLegacySession = synchronized(lock) { isActive && !isProtocol16 }
        if (blockedByLegacySession) return null
        val recorder = semanticSpansProvider() ?: return null
        val token = recorder.beginSpan(
            kind = SpanKind.API,
            name = apiSpanName(method, url),
            lib = lib,
            async = true,
            httpRef = httpRef,
            startNsOverride = startNsOverride,
        ) ?: return null
        return ApiSpanHandle(token, generation = null)
    }

    /**
     * Finishes an async `api` semantic span started by [beginApiSpan]. If the session has ended or changed since the
     * span began, closes its `Trace` async section without recording a stale span into the new session's ring.
     */
    fun endApiSpan(handle: ApiSpanHandle?, endNsOverride: Long? = null) {
        if (handle == null) return
        val token = handle.takeToken() ?: return
        openApiSpans.remove(handle)
        val recorder = semanticSpansProvider() ?: return
        val sameSession = handle.generation == null ||
            synchronized(lock) { isActive && isProtocol16 && handle.generation == generation }
        if (sameSession) {
            recorder.endSpan(token, endNsOverride = endNsOverride)
        } else {
            recorder.cancelSpan(token)
        }
    }

    private fun cancelStaleApiSpans(currentGeneration: Int) {
        if (openApiSpans.isEmpty()) return
        val recorder = semanticSpansProvider()
        val it = openApiSpans.iterator()
        while (it.hasNext()) {
            val handle = it.next()
            val gen = handle.generation
            if (gen != null && gen != currentGeneration) {
                it.remove()
                handle.takeToken()?.let { token -> recorder?.cancelSpan(token) }
            }
        }
    }

    /** The first active rule that matches, or null. */
    fun findMock(method: String, url: String): MockRule? {
        val rules = mocks
        return if (rules.isEmpty()) null else MockMatching.find(rules, method, url)
    }

    /** One info line per mocked request: `Mocked GET <redacted url> (rule m1): 200`. */
    fun logMocked(method: String, url: String, rule: MockRule) {
        val outcome = if (rule.action == MockAction.RESPOND) rule.status.toString() else rule.action.wire
        log(Log.INFO, "Mocked $method ${HttpRedaction.redactUrl(url)} (rule ${rule.id}): $outcome")
    }

    /** Logs [message] once per [key] for the process (e.g. a misplaced interceptor). */
    fun noticeOnce(key: String, message: String) {
        if (loggedNotices.size < MAX_LOGGED_KINDS && loggedNotices.add(key)) log(Log.WARN, message)
    }

    /**
     * An SDK failure contained by the interceptor: one warning per place and exception class, with the class name only
     * (a message can hold request data).
     */
    fun onSdkFailure(where: String, t: Throwable) {
        val key = "$where:${t.javaClass.name}"
        if (loggedFailures.size < MAX_LOGGED_KINDS && loggedFailures.add(key)) {
            log(Log.WARN, "Lionscope network capture: $where failed, the call goes on unchanged: ${t.javaClass.name}")
        }
    }

    private fun linkFor(recording: Recording): LinkPort? =
        if (isActive && recording.generation == generation) link else null

    private fun nextExchangeId(): Int {
        while (true) {
            val current = nextId.get()
            val next = if (current == Int.MAX_VALUE) 1 else current + 1
            if (nextId.compareAndSet(current, next)) return next
        }
    }

    private fun onSession(link: LinkPort, active: Boolean) {
        if (!active || isActive) {
            pendingUrlExchanges.finishAll()
        }
        val newGeneration: Int
        synchronized(lock) {
            generation++
            newGeneration = generation
            assembler.reset()
            mocks = emptyList()
            isActive = active && link.isServerVerified && DeviceLink.speaks(link.negotiatedVersion, DEVICE_PROTOCOL_V7)
            isProtocol16 = isActive && DeviceLink.speaks(link.negotiatedVersion, DEVICE_PROTOCOL_V16)
        }
        cancelStaleApiSpans(newGeneration)
    }

    private fun onMocksMessage(message: GatewayMessage) {
        val applied = synchronized(lock) {
            if (!isActive) return
            val applied = when (message) {
                is GatewayMessage.Mocks -> assembler.begin(message.rev, message.count)
                is GatewayMessage.Mock -> assembler.add(message.rev, message.index, message.rule)
                else -> null
            } ?: return
            mocks = applied.rules
            applied
        }
        if (applied.rev != MockSetAssembler.UNCONFIRMED) {
            link?.sendV7(MOCKS_APPLIED_SIZE_HINT) { HttpMessages.mocksApplied(applied.rev, applied.rules.size) }
        }
    }

    /** One exchange being recorded: [id] on the wire, [ts] its wall-clock start, [startNanos] its monotonic start. */
    class Recording(val id: Int, val ts: Long, val startNanos: Long, val generation: Int)

    /**
     * Session-bound, at-most-once handle for an in-flight `api` semantic span. Tracks the session [generation] it
     * belongs to (null for startup-buffered spans) so session changes cancel it rather than leaking into a new
     * session's ring or leaving an async `Trace` section open.
     */
    class ApiSpanHandle internal constructor(
        token: SemanticSpanRecorder.Token,
        val generation: Int?,
    ) {
        private val ref = AtomicReference<SemanticSpanRecorder.Token?>(token)

        internal fun takeToken(): SemanticSpanRecorder.Token? = ref.getAndSet(null)
    }

    companion object {
        private const val NANOS_PER_MS = 1_000_000.0
        private const val MAX_LOGGED_KINDS = 32
        private const val MAX_OPEN_API_SPANS = 512
        private const val MOCKS_APPLIED_SIZE_HINT = 48

        /** The process-wide instance behind `Lionscope.okHttpInterceptor()`; attached when the SDK installs. */
        val shared = NetworkCapture()

        /** Span name `"METHOD /path"` without query string so sensitive parameters never enter Trace section names. */
        internal fun apiSpanName(method: String, url: String): String {
            val path = try {
                URI(url).rawPath?.takeIf { it.isNotEmpty() } ?: "/"
            } catch (_: Exception) {
                val schemeEnd = url.indexOf("://")
                val authorityStart = if (schemeEnd >= 0) schemeEnd + 3 else 0
                val slash = url.indexOf('/', authorityStart)
                val query = url.indexOf('?', authorityStart)
                val hash = url.indexOf('#', authorityStart)
                val authorityEnd = listOf(slash, query, hash).filter { it >= 0 }.minOrNull() ?: url.length
                if (schemeEnd < 0 || slash < 0 || slash != authorityEnd) {
                    "/"
                } else {
                    val pathEnd = listOf(query, hash).filter { it >= 0 }.minOrNull() ?: url.length
                    url.substring(slash, pathEnd).ifEmpty { "/" }
                }
            }
            return HttpText.replaceControls("$method $path")
        }

        /** Logs a contained runtime hook failure once per place and exception class without touching OkHttp types. */
        @JvmStatic
        fun logHookFailure(where: String, t: Throwable) {
            shared.onSdkFailure(where, t)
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
