package io.github.risyadul.lionscope.probe

/**
 * Single source of truth for SDK recorder thresholds, ring/table bounds, and timing defaults (ADR 0005).
 *
 * <p>Thresholds can be configured in one place here (PR 16 revisits defaults with physical-device data).
 */
internal object RecorderConfig {
    const val NANOS_PER_MS = 1_000_000L
    const val MAX_THRESHOLD_MS = Long.MAX_VALUE / NANOS_PER_MS

    /** Default span threshold for precise (`nanoTime()`) app and boundary probes: 2 ms. */
    const val DEFAULT_APP_THRESHOLD_MS = 2L
    const val DEFAULT_APP_THRESHOLD_NS = DEFAULT_APP_THRESHOLD_MS * NANOS_PER_MS

    /** Default span threshold for coarse-clock deep-scope probes: 16 ms (one frame). */
    const val DEFAULT_DEEP_THRESHOLD_MS = 16L
    const val DEFAULT_DEEP_THRESHOLD_NS = DEFAULT_DEEP_THRESHOLD_MS * NANOS_PER_MS

    /** Default span threshold for semantic spans (network, db, inflate, image, compose, custom): 1 ms. */
    const val DEFAULT_SEMANTIC_THRESHOLD_MS = 1L
    const val DEFAULT_SEMANTIC_THRESHOLD_NS = DEFAULT_SEMANTIC_THRESHOLD_MS * NANOS_PER_MS

    /** Startup buffer window from process start until first verified v16 session: 30 s. */
    const val DEFAULT_STARTUP_WINDOW_MS = 30_000L

    /** Periodic span flush interval while a verified v16 session is active (ADR 0005: 250–500 ms). */
    const val DEFAULT_FLUSH_INTERVAL_MS = 300L

    /** Fixed span ring capacity (ADR 0005: 8 192 entries, power of 2). */
    const val SPAN_RING_CAPACITY = 8_192

    /** Maximum startup screen visits retained before a verified v16 session connects. */
    const val MAX_STARTUP_SCREEN_VISITS = 64

    /** Maximum startup per-visit methodStats snapshots retained before a verified v16 session connects. */
    const val MAX_STARTUP_METHOD_STATS = 64

    /** Conservative UTF-8 byte ceiling per batched `spans` NDJSON line (under 64 KiB wire cap). */
    const val MAX_SPANS_BATCH_TARGET_BYTES = 56 * 1024

    /** Maximum length of an `android.os.Trace` section name on Android. */
    const val MAX_TRACE_SECTION_CHARS = 127

    @Volatile
    var appThresholdNs: Long = DEFAULT_APP_THRESHOLD_NS
        private set

    @Volatile
    var deepThresholdNs: Long = DEFAULT_DEEP_THRESHOLD_NS
        private set

    @Volatile
    var semanticThresholdNs: Long = DEFAULT_SEMANTIC_THRESHOLD_NS
        private set

    internal fun msToNanosSaturating(ms: Long): Long {
        if (ms <= 0L) return 0L
        if (ms >= MAX_THRESHOLD_MS) return Long.MAX_VALUE
        return ms * NANOS_PER_MS
    }

    /** Updates all three span thresholds in one place and propagates probe thresholds to [Probe]. */
    fun configureThresholds(
        appThresholdMs: Long = DEFAULT_APP_THRESHOLD_MS,
        deepThresholdMs: Long = DEFAULT_DEEP_THRESHOLD_MS,
        semanticThresholdMs: Long = DEFAULT_SEMANTIC_THRESHOLD_MS,
    ) {
        val appNs = msToNanosSaturating(appThresholdMs)
        val deepNs = msToNanosSaturating(deepThresholdMs)
        val semanticNs = msToNanosSaturating(semanticThresholdMs)
        appThresholdNs = appNs
        deepThresholdNs = deepNs
        semanticThresholdNs = semanticNs
        Probe.setThresholdsNs(appNs, deepNs)
    }

    /** Resets thresholds back to ADR 0005 defaults (used by tests). */
    fun resetDefaults() {
        configureThresholds(
            appThresholdMs = DEFAULT_APP_THRESHOLD_MS,
            deepThresholdMs = DEFAULT_DEEP_THRESHOLD_MS,
            semanticThresholdMs = DEFAULT_SEMANTIC_THRESHOLD_MS,
        )
    }
}
