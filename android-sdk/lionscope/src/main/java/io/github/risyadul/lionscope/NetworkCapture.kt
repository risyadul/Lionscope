package io.github.risyadul.lionscope

import android.util.Log
import io.github.risyadul.lionscope.probe.SemanticSpanRecorder
import io.github.risyadul.lionscope.probe.TimelineRecorder
import java.net.URI
import java.util.Collections
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger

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

    /** Begins an async `api` semantic span linked to [httpRef] (returns null immediately when timeline recording is off). */
    fun beginApiSpan(method: String, url: String, lib: String?, httpRef: Int): SemanticSpanRecorder.Token? {
        val recorder = semanticSpansProvider() ?: return null
        return recorder.beginSpan(
            kind = SpanKind.API,
            name = apiSpanName(method, url),
            lib = lib,
            async = true,
            httpRef = httpRef,
        )
    }

    /** Finishes an async `api` semantic span started by [beginApiSpan]. */
    fun endApiSpan(token: SemanticSpanRecorder.Token?, endNsOverride: Long? = null) {
        if (token == null) return
        semanticSpansProvider()?.endSpan(token, endNsOverride = endNsOverride)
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
        synchronized(lock) {
            generation++
            assembler.reset()
            mocks = emptyList()
            isActive = active && link.isServerVerified && DeviceLink.speaks(link.negotiatedVersion, DEVICE_PROTOCOL_V7)
            isProtocol16 = isActive && DeviceLink.speaks(link.negotiatedVersion, DEVICE_PROTOCOL_V16)
        }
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

    companion object {
        private const val NANOS_PER_MS = 1_000_000.0
        private const val MAX_LOGGED_KINDS = 32
        private const val MOCKS_APPLIED_SIZE_HINT = 48

        /** The process-wide instance behind `Lionscope.okHttpInterceptor()`; attached when the SDK installs. */
        val shared = NetworkCapture()

        /** Span name `"METHOD /path"` without query string so sensitive parameters never enter Trace section names. */
        internal fun apiSpanName(method: String, url: String): String {
            val path = try {
                URI(url).rawPath?.takeIf { it.isNotEmpty() } ?: "/"
            } catch (_: Exception) {
                val schemeEnd = url.indexOf("://")
                val pathStart = if (schemeEnd >= 0) url.indexOf('/', schemeEnd + 3) else -1
                if (pathStart < 0) {
                    "/"
                } else {
                    val query = url.indexOf('?', pathStart)
                    val hash = url.indexOf('#', pathStart)
                    val end = listOf(query, hash).filter { it >= 0 }.minOrNull() ?: url.length
                    url.substring(pathStart, end).ifEmpty { "/" }
                }
            }
            return "$method $path"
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
