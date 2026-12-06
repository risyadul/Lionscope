package io.github.risyadul.lionscope

import android.util.Log
import io.github.risyadul.lionscope.probe.SemanticSpanRecorder
import io.github.risyadul.lionscope.probe.TimelineRecorder
import java.lang.ref.ReferenceQueue
import java.lang.ref.WeakReference
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList

/**
 * Shared support helpers for semantic hook trackers (`SqliteSpanTracker`, `InflateSpanTracker`,
 * `GlideImageTracker`, `Coil2ImageTracker`, `Coil3ImageTracker`): one-shot failure logging, bounded weak
 * identity caching, lazy session-change cancellation listeners, and isolated test seams.
 */
internal object SemanticHookSupport {
    private val loggedFailureKeys = ConcurrentHashMap.newKeySet<String>()
    private val sessionChangeListeners = CopyOnWriteArrayList<() -> Unit>()

    /** Test seam to supply an isolated [SemanticSpanRecorder] without mutating [TimelineRecorder.shared]. */
    @Volatile
    internal var recorderOverride: SemanticSpanRecorder? = null

    /** Test seam to supply monotonic timestamps in tests (`System.nanoTime()` by default). */
    @Volatile
    internal var nanoTimeOverride: (() -> Long)? = null

    fun recorder(): SemanticSpanRecorder = recorderOverride ?: TimelineRecorder.shared.semanticSpans

    fun nanoTime(): Long = nanoTimeOverride?.invoke() ?: System.nanoTime()

    /**
     * Registers a lazy tracker callback invoked when [TimelineRecorder.shared] changes session generation,
     * stops recording, or expires startup buffering so async image trackers cancel open `Trace` sections
     * without eagerly loading optional Glide/Coil classes. Listeners always evaluate eligibility against the
     * recorder's current live state so out-of-order notifications across threads can never cancel valid spans.
     */
    fun registerSessionChangeListener(listener: () -> Unit) {
        sessionChangeListeners.addIfAbsent(listener)
    }

    /** Notifies loaded semantic trackers (off `TimelineRecorder.stateLock`) that recording/session state changed. */
    fun notifySessionStateChanged() {
        for (listener in sessionChangeListeners) {
            try {
                listener()
            } catch (e: VirtualMachineError) {
                throw e
            } catch (t: Throwable) {
                logHookFailure("session-change", t)
            }
        }
    }

    @JvmStatic
    fun logHookFailure(key: String, error: Throwable) {
        if (!loggedFailureKeys.add(key)) return
        try {
            Log.w(LOG_TAG, "Lionscope semantic hook ($key) failed: $error")
        } catch (_: Throwable) {
            // Contain logging failures.
        }
    }

    internal fun resetForTesting() {
        recorderOverride = null
        nanoTimeOverride = null
        loggedFailureKeys.clear()
    }
}

/**
 * Bounded, lock-free-read weak reference-identity map (`System.identityHashCode` + `===` + [ReferenceQueue])
 * so compiled SQLite statements and image-loader builders are never retained past their own lifetime.
 */
internal class ConcurrentWeakIdentityMap<V : Any>(private val maxEntries: Int) {
    private val map = ConcurrentHashMap<IdentityKey, V>()
    private val queue = ReferenceQueue<Any>()

    operator fun get(target: Any): V? = map[LookupKey(target)]

    operator fun set(target: Any, value: V) {
        expungeStale()
        val lookup = LookupKey(target)
        if (map.containsKey(lookup)) {
            map[lookup] = value
            return
        }
        if (map.size >= maxEntries) {
            val it = map.keys.iterator()
            if (it.hasNext()) {
                map.remove(it.next())
            }
        }
        map[WeakIdentityKey(target, queue)] = value
    }

    fun putIfAbsent(target: Any, value: V): V? {
        expungeStale()
        val existing = map[LookupKey(target)]
        if (existing != null) return existing
        if (map.size >= maxEntries) {
            val it = map.keys.iterator()
            if (it.hasNext()) {
                map.remove(it.next())
            }
        }
        return map.putIfAbsent(WeakIdentityKey(target, queue), value)
    }

    fun clear() {
        map.clear()
        while (queue.poll() != null) {
            // Drain queue.
        }
    }

    private fun expungeStale() {
        while (true) {
            val stale = queue.poll() ?: break
            if (stale is WeakIdentityKey) {
                map.remove(stale)
            }
        }
    }

    private interface IdentityKey {
        val identityHash: Int
        fun referent(): Any?
    }

    private class LookupKey(private val target: Any) : IdentityKey {
        override val identityHash: Int = System.identityHashCode(target)
        override fun referent(): Any = target
        override fun hashCode(): Int = identityHash
        override fun equals(other: Any?): Boolean =
            this === other || (other is IdentityKey && other.referent() === target)
    }

    private class WeakIdentityKey(
        target: Any,
        queue: ReferenceQueue<Any>,
    ) : WeakReference<Any>(target, queue), IdentityKey {
        override val identityHash: Int = System.identityHashCode(target)
        override fun referent(): Any? = get()
        override fun hashCode(): Int = identityHash
        override fun equals(other: Any?): Boolean {
            if (this === other) return true
            if (other !is IdentityKey) return false
            val mine = get() ?: return false
            return mine === other.referent()
        }
    }
}
