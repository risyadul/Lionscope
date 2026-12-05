package io.github.risyadul.lionscope

import java.lang.ref.ReferenceQueue
import java.lang.ref.WeakReference
import java.util.concurrent.ConcurrentHashMap

/**
 * Weak, reference-identity registry of excluded `OkHttpClient` and `OkHttpClient.Builder` instances (ADR 0005,
 * issue #78).
 *
 * Keeps zero `okhttp3.*` references so `OkHttpHooks` and apps without OkHttp never load OkHttp classes.
 * Marked clients and builders are stored solely via [WeakReference] keys (`System.identityHashCode` + `===`)
 * drained through a [ReferenceQueue], so neither clients nor builders are ever retained past their own lifetime.
 */
internal object ExcludedOkHttpClients {
    private const val MAX_ENTRIES = 4096

    private val marked = WeakIdentitySet(MAX_ENTRIES)

    /** Test seam to configure package-prefix exclusions without a generated `LionscopeBuildInfo`. */
    @Volatile
    internal var excludedPackagesOverride: Set<String>? = null

    /** Test seam to simulate an internal hook failure and verify containment in `OkHttpHooks`. */
    @Volatile
    internal var failureForTest: Throwable? = null

    @JvmStatic
    fun markExcluded(client: Any) {
        failureForTest?.let { throw it }
        marked.add(client)
    }

    @JvmStatic
    fun onNewBuilder(client: Any, builder: Any) {
        failureForTest?.let { throw it }
        if (isClientExcluded(client)) {
            marked.add(builder)
        }
    }

    @JvmStatic
    fun onBuild(builder: Any, client: Any) {
        failureForTest?.let { throw it }
        if (marked.contains(builder)) {
            marked.add(client)
        }
    }

    /**
     * Returns `true` when [client] was marked at construction/build time in an excluded package, derived via
     * `newBuilder().build()` from an excluded client, or is an `OkHttpClient` subclass declared in an excluded
     * package.
     */
    fun isClientExcluded(client: Any): Boolean {
        if (marked.contains(client)) return true
        return isPackageExcluded(client.javaClass.name)
    }

    internal fun isMarkedForTest(target: Any): Boolean = marked.contains(target)

    private fun isPackageExcluded(className: String): Boolean {
        val override = excludedPackagesOverride
        return if (override != null) {
            NetworkExclusions.isPackageExcluded(className, NetworkExclusions.normalizePackagePrefixes(override))
        } else {
            NetworkCapture.shared.isPackageExcluded(className)
        }
    }

    internal fun clear() {
        marked.clear()
        excludedPackagesOverride = null
        failureForTest = null
    }
}

/**
 * Lock-free-read, bounded, weak reference-identity set reusing the same `System.identityHashCode` + `===` +
 * [ReferenceQueue] pattern as `ClientListCache` in `OkHttpAutoCapture.kt`.
 */
private class WeakIdentitySet(private val maxEntries: Int) {
    private val map = ConcurrentHashMap<IdentityKey, Boolean>()
    private val queue = ReferenceQueue<Any>()

    fun contains(target: Any): Boolean = map.containsKey(LookupKey(target))

    fun add(target: Any) {
        expungeStale()
        if (map.containsKey(LookupKey(target))) return
        if (map.size >= maxEntries) {
            val it = map.keys.iterator()
            if (it.hasNext()) {
                map.remove(it.next())
            }
        }
        map[WeakIdentityKey(target, queue)] = java.lang.Boolean.TRUE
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
