package io.github.risyadul.lionscope

import io.github.risyadul.lionscope.probe.SemanticSpanRecorder
import java.net.URI
import java.util.Collections
import java.util.concurrent.ConcurrentHashMap

/**
 * Tracks in-flight async `api` semantic spans owned by [NetworkCapture] (ADR 0005, #108 & #79).
 *
 * Keeps live session spans bound to their session generation (`startupOverride = false`) so session changes cancel
 * them rather than leaking into a new session's ring or leaving an async `Trace` section open, and links startup
 * buffer exchanges (`startupOverride = true`, `httpRef = recording.id`) so they record into the startup ring and
 * finish cleanly into the first verified Protocol 16 session (or cancel cleanly if startup expires/drops).
 */
internal class ApiSpanTracker(
    private val semanticSpansProvider: () -> SemanticSpanRecorder?,
    private val isLiveEligible: (NetworkCapture.Recording) -> Boolean,
    private val isStartupEligible: (NetworkCapture.Recording) -> Boolean,
    private val isLiveGenerationActive: (Int) -> Boolean,
    private val isStartupStillActive: () -> Boolean,
    private val isBlockedByLegacySession: () -> Boolean,
) {
    private val openSpans: MutableSet<NetworkCapture.ApiSpanHandle> = Collections.newSetFromMap(ConcurrentHashMap())

    fun begin(
        recording: NetworkCapture.Recording,
        method: String,
        url: String,
        lib: String?,
    ): NetworkCapture.ApiSpanHandle? {
        val eligible = if (recording.isStartup) isStartupEligible(recording) else isLiveEligible(recording)
        if (!eligible) return null
        val recorder = semanticSpansProvider() ?: return null
        val token = recorder.beginSpan(
            kind = SpanKind.API,
            name = apiSpanName(method, url),
            lib = lib,
            async = true,
            httpRef = recording.id,
            startNsOverride = recording.startNanos,
            startupOverride = recording.isStartup,
        ) ?: return null
        val handle = NetworkCapture.ApiSpanHandle(
            token = token,
            generation = if (recording.isStartup) null else recording.generation,
            isStartup = recording.isStartup,
        )
        if (openSpans.size < MAX_OPEN_API_SPANS) {
            openSpans.add(handle)
        }
        // Re-check after registering so a concurrent onSession or startup expiry cannot miss cancelling this handle.
        val stillEligible = if (recording.isStartup) isStartupEligible(recording) else isLiveEligible(recording)
        if (!stillEligible) {
            openSpans.remove(handle)
            handle.takeToken()?.let { recorder.cancelSpan(it) }
            return null
        }
        return handle
    }

    fun beginUnbound(
        method: String,
        url: String,
        lib: String?,
        httpRef: Int,
        startNsOverride: Long? = null,
    ): NetworkCapture.ApiSpanHandle? {
        if (isBlockedByLegacySession()) return null
        val recorder = semanticSpansProvider() ?: return null
        val token = recorder.beginSpan(
            kind = SpanKind.API,
            name = apiSpanName(method, url),
            lib = lib,
            async = true,
            httpRef = httpRef,
            startNsOverride = startNsOverride,
        ) ?: return null
        return NetworkCapture.ApiSpanHandle(token = token, generation = null, isStartup = false)
    }

    fun end(handle: NetworkCapture.ApiSpanHandle?, endNsOverride: Long? = null) {
        if (handle == null) return
        val token = handle.takeToken() ?: return
        openSpans.remove(handle)
        val recorder = semanticSpansProvider() ?: return
        val valid = when {
            handle.isStartup -> isStartupStillActive()
            handle.generation == null -> true
            else -> isLiveGenerationActive(handle.generation)
        }
        if (valid) {
            recorder.endSpan(token, endNsOverride = endNsOverride)
        } else {
            recorder.cancelSpan(token)
        }
    }

    fun cancelStale(currentGeneration: Int, cancelStartup: Boolean) {
        if (openSpans.isEmpty()) return
        val recorder = semanticSpansProvider()
        val it = openSpans.iterator()
        while (it.hasNext()) {
            val handle = it.next()
            val shouldCancel = (handle.generation != null && handle.generation != currentGeneration) ||
                (cancelStartup && handle.isStartup)
            if (shouldCancel) {
                it.remove()
                handle.takeToken()?.let { token -> recorder?.cancelSpan(token) }
            }
        }
    }

    fun cancelStartupOnly() {
        if (openSpans.isEmpty()) return
        val recorder = semanticSpansProvider()
        val it = openSpans.iterator()
        while (it.hasNext()) {
            val handle = it.next()
            if (handle.isStartup) {
                it.remove()
                handle.takeToken()?.let { token -> recorder?.cancelSpan(token) }
            }
        }
    }

    companion object {
        private const val MAX_OPEN_API_SPANS = 512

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
    }
}
