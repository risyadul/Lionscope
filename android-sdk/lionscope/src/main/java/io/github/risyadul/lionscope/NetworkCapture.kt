package io.github.risyadul.lionscope

import android.os.Build
import android.util.Log
import io.github.risyadul.lionscope.probe.SemanticSpanRecorder
import io.github.risyadul.lionscope.probe.TimelineRecorder
import java.util.Collections
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import java.util.concurrent.locks.LockSupport

/**
 * The network inspector's state, without any OkHttp type (the interceptor in [LionscopeOkHttpInterceptor] and
 * [UrlConnectionCapture] feed it): whether live capture or the pre-session startup buffer is on, the live rate cap,
 * exchange ids, and the active mock rules.
 *
 * Live capture is active only while the link is a welcomed profiling session at v7+ whose welcome carried a valid link
 * proof ([LinkPort.isServerVerified]; [isActive]). Before a verified profiling session connects, eligible debuggable
 * main processes buffer startup exchanges from both OkHttp and `HttpURLConnection` in memory for up to 30 s
 * ([StartupNetworkBuffer]: 256 exchanges, 2 MiB, 64 KiB text bodies), flushed with `startup: true` only into the first
 * verified Protocol 16 profiling session and dropped otherwise. Mock rules arrive from the server per session (never
 * applied to startup exchanges) and are cleared whenever the session starts or ends. Everything here is called from
 * app threads or link threads, never blocks, and never throws into callers.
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
    private val apiLevel: Int = Build.VERSION.SDK_INT,
    private val readBuildInfoMainProcess: () -> String? = StartupNetworkBuffer::reflectBuildInfoMainProcessName,
    private val readApi28ProcessName: () -> String? = StartupNetworkBuffer::readAndroidProcessName,
    startupWindowMs: Long = StartupNetworkBuffer.DEFAULT_STARTUP_WINDOW_MS,
    startupMaxExchanges: Int = StartupNetworkBuffer.DEFAULT_MAX_EXCHANGES,
    startupMaxBytes: Long = StartupNetworkBuffer.DEFAULT_MAX_BYTES,
    enableStartupExpiryTimer: Boolean = true,
    startupFlushChunkDelayMs: Long = StartupNetworkFlusher.DEFAULT_CHUNK_DELAY_MS,
    startupFlushSleepNanos: (Long) -> Unit = LockSupport::parkNanos,
    startupFlushThreadStarter: (Runnable) -> Thread = StartupNetworkFlusher.defaultThreadStarter,
    private val elapsedSinceProcessStartMs: () -> Long = StartupNetworkBuffer::defaultElapsedSinceProcessStartMs,
) {
    internal enum class StartupEligibility {
        /** Eligibility has not been evaluated yet. */
        UNINITIALIZED,

        /** No `LionscopeBuildInfo` on classpath and `confirmMainProcess` has not run. */
        NO_BUILD_INFO,

        /** API 23–27 with `LionscopeBuildInfo`: buffering provisionally until `confirmMainProcess` or 30 s expiry. */
        PROVISIONAL,

        /** Debuggable main process confirmed (API 28+ static match or `LionscopeRuntime.installIfEligible`). */
        CONFIRMED_MAIN,

        /** Secondary process or non-debuggable build; startup buffering stays permanently off. */
        INELIGIBLE,
    }

    /** True while live exchanges are recorded and mocks apply (verified v7+ profiling session). */
    @Volatile
    var isActive = false
        private set

    /** True while active on a negotiated Protocol 16 link (gates request-time `lib` attribution). */
    @Volatile
    var isProtocol16 = false
        private set

    /** Current startup buffer process eligibility. */
    @Volatile
    var startupEligibility: StartupEligibility = StartupEligibility.UNINITIALIZED
        private set

    /** Fast-path flag: true while the pre-session startup network buffer is accepting exchanges. */
    @Volatile
    private var startupBufferingFast = false

    /** Fast-path flag: true until [bootstrapStartupEligibility] has run once. */
    @Volatile
    private var needsBootstrapFast = true

    /** The active rule set, in the server's precedence order (immutable; replaced as a whole). */
    @Volatile
    var mocks: List<MockRule> = emptyList()
        private set

    @Volatile
    private var link: LinkPort? = null

    /** Bumped on every live session change, so a record started in one session is never sent on the next one. */
    @Volatile
    private var generation = 0

    /** Generation recorded when startup buffering began (distinguishes startup recordings from live ones). */
    private var startupGeneration = 0

    private val lock = Any()
    private val assembler = MockSetAssembler()
    private val nextId = AtomicInteger(0)
    private val dropped = AtomicInteger(0)
    private val bucket = TokenBucket(HTTP_EXCHANGES_PER_SECOND, HTTP_EXCHANGE_BURST, nanoTime)

    private val startupBuffer = StartupNetworkBuffer(
        windowMs = startupWindowMs,
        maxExchanges = startupMaxExchanges,
        maxBytes = startupMaxBytes,
        nanoTime = nanoTime,
        enableExpiryTimer = enableStartupExpiryTimer,
        onBackgroundExpired = ::onStartupBackgroundExpired,
    )

    private val flusher = StartupNetworkFlusher(
        lock = lock,
        chunkDelayMs = startupFlushChunkDelayMs,
        sleepNanos = startupFlushSleepNanos,
        threadStarter = startupFlushThreadStarter,
        onFailure = ::onSdkFailure,
        isSessionStillValid = { targetLink, expectedGen ->
            isActive && isProtocol16 && generation == expectedGen && link === targetLink
        },
    )

    // ConcurrentHashMap.newKeySet is API 24.
    private class NormalizedSetCache(val raw: Set<String>, val normalized: Set<String>)

    private val loggedFailures: MutableSet<String> = Collections.newSetFromMap(ConcurrentHashMap())
    private val loggedNotices: MutableSet<String> = Collections.newSetFromMap(ConcurrentHashMap())
    private val apiSpans = ApiSpanTracker(
        semanticSpansProvider = semanticSpansProvider,
        isLiveEligible = { rec -> synchronized(lock) { isActive && isProtocol16 && rec.generation == generation } },
        isStartupEligible = { rec ->
            synchronized(lock) {
                rec.generation == startupGeneration &&
                    (startupBufferingFast || (isActive && isProtocol16 && flusher.isFlushedSessionLocked(generation)))
            }
        },
        isLiveGenerationActive = { gen -> synchronized(lock) { isActive && isProtocol16 && gen == generation } },
        isStartupStillActive = {
            synchronized(lock) {
                startupBufferingFast || (isActive && isProtocol16 && flusher.isFlushedSessionLocked(generation))
            }
        },
        isBlockedByLegacySession = { synchronized(lock) { isActive && !isProtocol16 } },
    )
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
     * Fast-path check for OkHttp and `HttpURLConnection`: true when either live capture or the pre-session startup
     * buffer is capturing exchanges. Evaluates `LionscopeBuildInfo` lazily once (zero `Context`, zero I/O).
     */
    fun isCapturing(): Boolean {
        if (isActive) return true
        if (startupBufferingFast) {
            if (checkStartupExpiry()) return false
            return startupBufferingFast || isActive
        }
        if (!needsBootstrapFast) return false
        return bootstrapStartupEligibility()
    }

    /** True while the startup buffer is open and within its 30 s window (false once flushed, expired, or ineligible). */
    fun isStartupBuffering(): Boolean {
        if (!startupBufferingFast) return false
        if (checkStartupExpiry()) return false
        return startupBufferingFast
    }

    /** True when `httpRequest.lib` should be resolved (live Protocol 16 session or startup buffer). */
    fun shouldResolveLib(recording: Recording): Boolean = recording.isStartup || isProtocol16

    /**
     * Called by `LionscopeRuntime.installIfEligible` once debuggable + main process is verified. Starts the 30 s
     * startup buffer (including for manual `Lionscope.okHttpInterceptor()` without the Gradle plugin) unless already
     * buffering, active, flushed, expired, or marked ineligible.
     */
    fun confirmMainProcess() {
        synchronized(lock) {
            if (startupEligibility == StartupEligibility.INELIGIBLE) return
            startupEligibility = StartupEligibility.CONFIRMED_MAIN
            needsBootstrapFast = false
            if (!isActive && startupBuffer.state == StartupNetworkBuffer.State.IDLE) {
                if (startupBuffer.start(nanoTime(), elapsedSinceProcessStartMs())) {
                    startupGeneration = generation
                    startupBufferingFast = true
                }
            }
        }
    }

    /** Called when runtime checks prove this process is non-debuggable or not the main process. */
    fun markIneligible() {
        var hadStartup = false
        val threadToStop: Thread?
        synchronized(lock) {
            hadStartup = startupBufferingFast
            startupEligibility = StartupEligibility.INELIGIBLE
            needsBootstrapFast = false
            startupBufferingFast = false
            startupBuffer.drop()
            threadToStop = flusher.resetLocked()
        }
        flusher.stopThread(threadToStop)
        if (hadStartup) {
            apiSpans.cancelStartupOnly()
            pendingUrlExchanges.finishStartupOnly()
        }
    }

    /**
     * Starts recording an exchange: null when neither live capture nor startup buffering is on, or when live capture
     * is over the rate cap (counted and reported as `dropped` with the next recorded request).
     */
    fun begin(): Recording? {
        if (!isCapturing()) return null
        if (isActive) {
            if (!bucket.tryTake()) {
                if (dropped.get() < MAX_HTTP_DROPPED) dropped.incrementAndGet()
                return null
            }
            return Recording(nextExchangeId(), clock(), nanoTime(), generation, isStartup = false)
        }
        var expiredNow = false
        val recording = synchronized(lock) {
            if (isActive) {
                if (!bucket.tryTake()) {
                    if (dropped.get() < MAX_HTTP_DROPPED) dropped.incrementAndGet()
                    return@synchronized null
                }
                return@synchronized Recording(nextExchangeId(), clock(), nanoTime(), generation, isStartup = false)
            }
            val now = nanoTime()
            if (startupBufferingFast && startupBuffer.isBuffering(now)) {
                Recording(nextExchangeId(), clock(), now, startupGeneration, isStartup = true)
            } else {
                if (startupBufferingFast) {
                    expiredNow = true
                    markStartupExpiredLocked()
                }
                null
            }
        }
        if (expiredNow) {
            apiSpans.cancelStartupOnly()
            pendingUrlExchanges.finishStartupOnly()
        }
        return recording
    }

    /** The `dropped` count for the next `httpRequest`, reset by the call. */
    fun takeDropped(): Int = dropped.getAndSet(0).coerceIn(0, MAX_HTTP_DROPPED)

    fun nowNanos(): Long = nanoTime()

    fun elapsedMs(recording: Recording): Double = (nanoTime() - recording.startNanos) / NANOS_PER_MS

    fun sendRequest(recording: Recording, record: HttpRequestRecord) {
        if (!recording.isStartup) {
            val link = linkFor(recording) ?: return
            onRawRequest?.invoke(record)
            flusher.recordLiveLine()
            val originalValues = DeviceLink.speaks(link.negotiatedVersion, DEVICE_PROTOCOL_V14)
            val protocol16 = DeviceLink.speaks(link.negotiatedVersion, DEVICE_PROTOCOL_V16)
            link.sendV7(record.sizeHint()) {
                HttpMessages.httpRequest(record, originalValues = originalValues, protocol16 = protocol16)
            }
            return
        }

        val startupRecord = StartupNetworkBuffer.ensureStartupFlag(record)
        var expiredNow = false
        var directLink: LinkPort? = null
        var directRecord: HttpRequestRecord? = null
        var directGen = -1
        var notifyRaw = false
        synchronized(lock) {
            val now = nanoTime()
            if (startupBufferingFast && recording.generation == startupGeneration) {
                if (startupBuffer.recordRequest(startupRecord, now)) {
                    notifyRaw = true
                } else if (startupBuffer.state == StartupNetworkBuffer.State.EXPIRED) {
                    expiredNow = true
                    markStartupExpiredLocked()
                }
            } else if (
                isActive &&
                isProtocol16 &&
                flusher.isFlushedSessionLocked(generation) &&
                recording.generation == startupGeneration
            ) {
                val targetLink = link
                if (targetLink != null) {
                    val toEmit = flusher.acceptLateRequestLocked(startupRecord, generation, targetLink)
                    notifyRaw = true
                    if (toEmit != null) {
                        directLink = targetLink
                        directRecord = toEmit
                        directGen = generation
                    }
                }
            }
        }
        if (notifyRaw) {
            onRawRequest?.invoke(startupRecord)
        }
        if (expiredNow) {
            apiSpans.cancelStartupOnly()
            pendingUrlExchanges.finishStartupOnly()
            return
        }
        val target = directLink
        val emitRecord = directRecord
        if (target != null && emitRecord != null) {
            flusher.emitSingleRequest(target, emitRecord, directGen)
        }
    }

    fun sendResponse(recording: Recording, record: HttpResponseRecord) {
        if (!recording.isStartup) {
            val link = linkFor(recording) ?: return
            onRawResponse?.invoke(record)
            flusher.recordLiveLine()
            val originalValues = DeviceLink.speaks(link.negotiatedVersion, DEVICE_PROTOCOL_V14)
            link.sendV7(record.sizeHint()) { HttpMessages.httpResponse(record, originalValues = originalValues) }
            return
        }

        var expiredNow = false
        var directLink: LinkPort? = null
        var notifyRaw = false
        synchronized(lock) {
            val now = nanoTime()
            if (startupBufferingFast && recording.generation == startupGeneration) {
                if (startupBuffer.recordResponse(record, now)) {
                    notifyRaw = true
                } else if (startupBuffer.state == StartupNetworkBuffer.State.EXPIRED) {
                    expiredNow = true
                    markStartupExpiredLocked()
                }
            } else if (isActive && isProtocol16 && recording.generation == startupGeneration) {
                when (flusher.routeLateResponseLocked(record, generation)) {
                    StartupNetworkFlusher.ResponseRoute.ATTACHED -> notifyRaw = true
                    StartupNetworkFlusher.ResponseRoute.SEND_DIRECT -> {
                        directLink = link
                        notifyRaw = true
                    }
                    StartupNetworkFlusher.ResponseRoute.IGNORED -> Unit
                }
            }
        }
        if (notifyRaw) {
            onRawResponse?.invoke(record)
        }
        if (expiredNow) {
            apiSpans.cancelStartupOnly()
            pendingUrlExchanges.finishStartupOnly()
            return
        }
        val target = directLink
        if (target != null) {
            flusher.sendResponseOnLink(target, record)
        }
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

    internal fun startupBufferedCount(): Int = startupBuffer.size()

    internal fun startupBufferedBytes(): Long = startupBuffer.bytesUsed()

    internal fun startupEvictedCount(): Int = startupBuffer.evicted()

    internal fun startupPendingFlushCount(): Int = synchronized(lock) { flusher.pendingCountLocked() }

    internal fun closePendingReaper() {
        val threadToStop = synchronized(lock) { flusher.closeLocked() }
        flusher.stopThread(threadToStop)
        startupBuffer.close()
        pendingUrlExchanges.close()
    }

    /** Resolves the third-party library coordinate owning [className], or null when app-owned or unknown. */
    fun resolveCallerLibrary(className: String?): String? = libraryResolver(className)

    /**
     * Begins an async `api` semantic span bound to [recording] (sharing [Recording.startNanos] and
     * [Recording.generation]). Live recordings record with `startupOverride = false` bound to the active Protocol 16
     * session; startup recordings record with `startupOverride = true` while startup buffering or flushed into the
     * first verified Protocol 16 session.
     */
    fun beginApiSpan(recording: Recording, method: String, url: String, lib: String?): ApiSpanHandle? =
        apiSpans.begin(recording, method, url, lib)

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
    ): ApiSpanHandle? = apiSpans.beginUnbound(method, url, lib, httpRef, startNsOverride)

    /**
     * Finishes an async `api` semantic span started by [beginApiSpan]. If the session has ended or changed since the
     * span began, closes its `Trace` async section without recording a stale span into the new session's ring.
     */
    fun endApiSpan(handle: ApiSpanHandle?, endNsOverride: Long? = null) {
        apiSpans.end(handle, endNsOverride)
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

    private fun bootstrapStartupEligibility(): Boolean = synchronized(lock) {
        if (isActive) return true
        if (!needsBootstrapFast) return startupBufferingFast
        needsBootstrapFast = false
        if (startupEligibility != StartupEligibility.UNINITIALIZED) {
            return startupBufferingFast
        }
        val mainProcess = try {
            readBuildInfoMainProcess()
        } catch (_: Throwable) {
            null
        }
        if (mainProcess.isNullOrEmpty()) {
            startupEligibility = StartupEligibility.NO_BUILD_INFO
            return false
        }
        if (apiLevel >= 28) {
            val current = try {
                readApi28ProcessName()
            } catch (_: Throwable) {
                null
            }
            if (current == mainProcess) {
                startupEligibility = StartupEligibility.CONFIRMED_MAIN
                if (startupBuffer.start(nanoTime(), elapsedSinceProcessStartMs())) {
                    startupGeneration = generation
                    startupBufferingFast = true
                }
            } else {
                startupEligibility = StartupEligibility.INELIGIBLE
            }
        } else {
            startupEligibility = StartupEligibility.PROVISIONAL
            if (startupBuffer.start(nanoTime(), elapsedSinceProcessStartMs())) {
                startupGeneration = generation
                startupBufferingFast = true
            }
        }
        startupBufferingFast
    }

    private fun checkStartupExpiry(): Boolean {
        val expiredNow = synchronized(lock) {
            if (!startupBufferingFast) return false
            if (startupBuffer.expireIfDue(nanoTime())) {
                markStartupExpiredLocked()
                true
            } else {
                false
            }
        }
        if (expiredNow) {
            apiSpans.cancelStartupOnly()
            pendingUrlExchanges.finishStartupOnly()
        }
        return expiredNow
    }

    private fun onStartupBackgroundExpired() {
        val shouldFinishPending = synchronized(lock) {
            if (startupBufferingFast) {
                markStartupExpiredLocked()
                true
            } else {
                false
            }
        }
        if (shouldFinishPending) {
            apiSpans.cancelStartupOnly()
            pendingUrlExchanges.finishStartupOnly()
        }
    }

    private fun markStartupExpiredLocked() {
        startupBufferingFast = false
        if (startupEligibility == StartupEligibility.PROVISIONAL) {
            startupEligibility = StartupEligibility.INELIGIBLE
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
        val verifiedV7 = active && link.isServerVerified && DeviceLink.speaks(link.negotiatedVersion, DEVICE_PROTOCOL_V7)
        val verifiedV16 = verifiedV7 && DeviceLink.speaks(link.negotiatedVersion, DEVICE_PROTOCOL_V16)

        // When ending or replacing an active live session, finalize live pending URL exchanges before bumping
        // generation so their responses can still enqueue on the closing link.
        if ((!active && isActive) || (verifiedV7 && isActive)) {
            pendingUrlExchanges.finishAll()
        }
        val transition = synchronized(lock) {
            if (!verifiedV7) deactivateSessionLocked() else activateSessionLocked(verifiedV16)
        }

        flusher.stopThread(transition.threadToStop)
        if (transition.cancelLiveSpans || transition.cancelStartupSpans) {
            apiSpans.cancelStale(transition.generation, cancelStartup = transition.cancelStartupSpans)
        }
        if (transition.finishDroppedStartup) {
            pendingUrlExchanges.finishStartupOnly()
        }
        if (transition.flushGen >= 0) {
            flusher.flushInitialAndSchedule(link, transition.flushGen)
        }
    }

    private fun deactivateSessionLocked(): SessionTransition {
        assembler.reset()
        mocks = emptyList()
        if (!isActive) {
            // Unverified or pre-v7 link connected/disconnected while startup buffering is running:
            // never flush startup data to it, and leave the startup buffer intact until a verified v16
            // session connects or the 30 s startup window expires.
            return SessionTransition(generation = generation)
        }
        generation++
        isActive = false
        isProtocol16 = false
        return SessionTransition(
            generation = generation,
            threadToStop = flusher.resetLocked(),
            cancelLiveSpans = true,
            cancelStartupSpans = true,
        )
    }

    private fun activateSessionLocked(verifiedV16: Boolean): SessionTransition {
        generation++
        assembler.reset()
        mocks = emptyList()
        val threadToStop = flusher.resetLocked()
        isActive = true
        isProtocol16 = verifiedV16

        if (!verifiedV16) {
            // Verified v7..v15 session: never flush v16 startup exchanges to an older server; drop startup buffer.
            val wasBuffering = startupBufferingFast
            startupBufferingFast = false
            startupBuffer.drop()
            return SessionTransition(
                generation = generation,
                threadToStop = threadToStop,
                finishDroppedStartup = wasBuffering,
                cancelLiveSpans = true,
                cancelStartupSpans = true,
            )
        }

        if (startupEligibility == StartupEligibility.PROVISIONAL) {
            startupEligibility = StartupEligibility.CONFIRMED_MAIN
        }
        val wasBuffering = startupBufferingFast
        val snapshot = if (wasBuffering) startupBuffer.takeForFlush(nanoTime()) else null
        startupBufferingFast = false
        return when {
            snapshot != null -> {
                flusher.prepareLocked(snapshot, generation)
                SessionTransition(
                    generation = generation,
                    threadToStop = threadToStop,
                    flushGen = generation,
                    cancelLiveSpans = true,
                    cancelStartupSpans = false,
                )
            }
            wasBuffering -> {
                // Startup window expired right before this verified v16 session connected.
                markStartupExpiredLocked()
                SessionTransition(
                    generation = generation,
                    threadToStop = threadToStop,
                    finishDroppedStartup = true,
                    cancelLiveSpans = true,
                    cancelStartupSpans = true,
                )
            }
            else -> {
                // A session started without startup buffering active: never start startup buffering later.
                startupBuffer.drop()
                SessionTransition(
                    generation = generation,
                    threadToStop = threadToStop,
                    cancelLiveSpans = true,
                    cancelStartupSpans = true,
                )
            }
        }
    }

    private class SessionTransition(
        val generation: Int,
        val threadToStop: Thread? = null,
        val finishDroppedStartup: Boolean = false,
        val flushGen: Int = -1,
        val cancelLiveSpans: Boolean = false,
        val cancelStartupSpans: Boolean = false,
    )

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

    /**
     * One exchange being recorded: [id] on the wire, [ts] its wall-clock start, [startNanos] its monotonic start,
     * [generation] the capture generation it began in, and [isStartup] whether it was captured in the pre-session
     * startup buffer.
     */
    class Recording(
        val id: Int,
        val ts: Long,
        val startNanos: Long,
        val generation: Int,
        val isStartup: Boolean = false,
    )

    /**
     * Session-bound, at-most-once handle for an in-flight `api` semantic span. Tracks the session [generation] it
     * belongs to (null for startup-buffered spans) so session changes cancel it rather than leaking into a new
     * session's ring or leaving an async `Trace` section open.
     */
    class ApiSpanHandle internal constructor(
        token: SemanticSpanRecorder.Token,
        val generation: Int?,
        val isStartup: Boolean = false,
    ) {
        private val ref = AtomicReference<SemanticSpanRecorder.Token?>(token)

        internal fun takeToken(): SemanticSpanRecorder.Token? = ref.getAndSet(null)
    }

    companion object {
        private const val NANOS_PER_MS = 1_000_000.0
        private const val MAX_LOGGED_KINDS = 32
        private const val MOCKS_APPLIED_SIZE_HINT = 48

        /** The process-wide instance behind `Lionscope.okHttpInterceptor()` and auto-capture; attached on SDK install. */
        val shared = NetworkCapture()

        /** Span name `"METHOD /path"` without query string so sensitive parameters never enter Trace section names. */
        internal fun apiSpanName(method: String, url: String): String = ApiSpanTracker.apiSpanName(method, url)

        /** Logs a contained runtime hook failure once per place and exception class without touching OkHttp types. */
        @JvmStatic
        fun logHookFailure(where: String, t: Throwable) {
            shared.onSdkFailure(where, t)
        }
    }
}
