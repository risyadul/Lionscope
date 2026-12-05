package io.github.risyadul.lionscope

import okhttp3.Interceptor
import okhttp3.OkHttpClient
import okhttp3.Request
import java.lang.ref.ReferenceQueue
import java.lang.ref.WeakReference
import java.lang.reflect.Method
import java.util.AbstractList
import java.util.Collections
import java.util.RandomAccess
import java.util.concurrent.ConcurrentHashMap

/**
 * Runtime backing for `OkHttpHooks.interceptors(Object, List)` (ADR 0005, issue #77).
 *
 * Keeps all `okhttp3.*` references out of `OkHttpHooks` so OkHttp stays strictly `compileOnly`.
 *
 * Behaviour:
 * - Returns `interceptors` unchanged if `client` is not an [OkHttpClient].
 * - If `interceptors` or `client.networkInterceptors` already contains a manual Lionscope interceptor
 *   (`Lionscope.okHttpInterceptor()`), strips any copied auto-interceptors (from `newBuilder()`) and adds
 *   nothing so the app's own placement wins and each request is recorded once.
 * - Otherwise strips every existing auto-interceptor and appends the auto-interceptor as the **last**
 *   application interceptor so it sees what the app's interceptors send and mocks pass back through them.
 * - Caches the result weakly by `client` reference identity (verifying the original list identity),
 *   preventing cross-client collisions on OkHttp 5 where empty interceptor lists share a singleton.
 */
internal object OkHttpAutoCapture {
    private const val MAX_CACHE_ENTRIES = 512

    private val cache = ClientListCache(MAX_CACHE_ENTRIES)

    /** Test seam to plug a `NetworkHarness`'s isolated auto-interceptor into `OkHttpHooks.interceptors()`. */
    @Volatile
    internal var autoInterceptorOverride: Interceptor? = null

    /** Test seam to simulate an internal hook failure and verify containment in `OkHttpHooks`. */
    @Volatile
    internal var failureForTest: Throwable? = null

    @JvmStatic
    fun <T> interceptors(client: Any, interceptors: List<T>): List<T> {
        failureForTest?.let { throw it }
        if (client !is OkHttpClient) return interceptors
        if (ExcludedOkHttpClients.isClientExcluded(client)) {
            return stripAutoInterceptors(interceptors)
        }
        val auto = autoInterceptorOverride ?: LionscopeOkHttpInterceptor.auto
        cache.get(client, interceptors, auto)?.let { cached ->
            @Suppress("UNCHECKED_CAST")
            return cached as List<T>
        }
        val plan = computePlan(client, interceptors)
        val materialized = materialize(interceptors, auto, plan)
        cache.put(client, interceptors, auto, plan, materialized)
        return materialized
    }

    private fun <T> stripAutoInterceptors(interceptors: List<T>): List<T> {
        var hasAuto = false
        for (i in 0 until interceptors.size) {
            val item = interceptors[i]
            if (item is LionscopeOkHttpInterceptor && item.isAuto) {
                hasAuto = true
                break
            }
        }
        if (!hasAuto) return interceptors
        val out = ArrayList<T>(interceptors.size)
        for (i in 0 until interceptors.size) {
            val item = interceptors[i]
            if (item !is LionscopeOkHttpInterceptor || !item.isAuto) {
                out.add(item)
            }
        }
        return Collections.unmodifiableList(out)
    }

    internal fun <T> computeInterceptors(
        client: OkHttpClient,
        interceptors: List<T>,
        autoInterceptor: Interceptor,
    ): List<T> = materialize(interceptors, autoInterceptor, computePlan(client, interceptors))

    private fun computePlan(client: OkHttpClient, interceptors: List<*>): CachePlan {
        var hasManual = false
        var hasAuto = false
        for (i in 0 until interceptors.size) {
            val item = interceptors[i]
            if (item is LionscopeOkHttpInterceptor) {
                if (item.isAuto) {
                    hasAuto = true
                } else {
                    hasManual = true
                }
            }
        }
        if (!hasManual) {
            val network = client.networkInterceptors
            for (i in 0 until network.size) {
                val item = network[i]
                if (item is LionscopeOkHttpInterceptor && !item.isAuto) {
                    hasManual = true
                    break
                }
            }
        }

        if (hasManual) {
            if (!hasAuto) return CachePlan(PlanMode.PASSTHROUGH, null)
            return CachePlan(PlanMode.STRIP_ONLY, collectNonAutoIndices(interceptors))
        }

        if (!hasAuto) {
            return CachePlan(PlanMode.APPEND_AUTO, null)
        }
        return CachePlan(PlanMode.STRIP_AND_APPEND, collectNonAutoIndices(interceptors))
    }

    private fun collectNonAutoIndices(interceptors: List<*>): IntArray {
        val indices = IntArray(interceptors.size)
        var count = 0
        for (i in 0 until interceptors.size) {
            val item = interceptors[i]
            if (item !is LionscopeOkHttpInterceptor || !item.isAuto) {
                indices[count++] = i
            }
        }
        return if (count == indices.size) indices else indices.copyOf(count)
    }

    internal fun <T> materialize(
        interceptors: List<T>,
        autoInterceptor: Interceptor,
        plan: CachePlan,
    ): List<T> = when (plan.mode) {
        PlanMode.PASSTHROUGH -> interceptors
        PlanMode.APPEND_AUTO -> {
            @Suppress("UNCHECKED_CAST")
            AppendedInterceptorList(interceptors, autoInterceptor as T)
        }
        PlanMode.STRIP_ONLY -> {
            val kept = plan.keptIndices ?: IntArray(0)
            val out = ArrayList<T>(kept.size)
            for (i in kept.indices) {
                out.add(interceptors[kept[i]])
            }
            Collections.unmodifiableList(out)
        }
        PlanMode.STRIP_AND_APPEND -> {
            val kept = plan.keptIndices ?: IntArray(0)
            val out = ArrayList<T>(kept.size + 1)
            for (i in kept.indices) {
                out.add(interceptors[kept[i]])
            }
            @Suppress("UNCHECKED_CAST")
            out.add(autoInterceptor as T)
            Collections.unmodifiableList(out)
        }
    }

    internal fun clearCache() {
        cache.clear()
        ExcludedOkHttpClients.clear()
        autoInterceptorOverride = null
        failureForTest = null
    }
}

/**
 * Resolves the Protocol 16 `httpRequest.lib` label at request time (ADR 0005, issue #77):
 * 1. Retrofit `retrofit2.Invocation` request tag (`method().declaringClass`) via `LionscopeLibraries`,
 *    authoritative when present (returns `null` for app-defined Retrofit interfaces).
 * 2. Otherwise, the first non-infrastructure caller stack frame after `okhttp3.internal.connection.RealCall`
 *    (bounded caller walk), looked up in `LionscopeLibraries`. If `RealCall` is absent from the stack
 *    (e.g. direct call or obfuscated OkHttp), returns `null` immediately rather than guessing from
 *    interceptor frames.
 * 3. Otherwise `null` (app-owned or unknown — never guesses).
 */
internal object OkHttpLibResolver {
    private const val REAL_CALL_CLASS = "okhttp3.internal.connection.RealCall"
    private const val REAL_CALL_INNER_PREFIX = "okhttp3.internal.connection.RealCall$"
    private const val MAX_CALLER_FRAMES = 32

    private class RetrofitReflection(val invocationClass: Class<*>, val methodGetter: Method)

    private val retrofitReflection: RetrofitReflection? by lazy {
        try {
            val cls = Class.forName("retrofit2.Invocation")
            val methodGetter = cls.getMethod("method")
            RetrofitReflection(cls, methodGetter)
        } catch (e: VirtualMachineError) {
            throw e
        } catch (_: Throwable) {
            null
        }
    }

    fun resolve(
        request: Request,
        libraryForClass: (String) -> String? = LibraryLookup::libraryForClass,
        isLookupAvailable: () -> Boolean = { LibraryLookup.isAvailable },
        stackProvider: () -> Array<StackTraceElement> = { Thread.currentThread().stackTrace },
    ): String? {
        if (!isLookupAvailable()) return null

        // 1. Retrofit Invocation tag (authoritative for both sync and async Retrofit calls).
        val retrofit = retrofitReflection
        if (retrofit != null) {
            val invocation = request.tag(retrofit.invocationClass)
            if (invocation != null) {
                val method = try {
                    retrofit.methodGetter.invoke(invocation) as? Method
                } catch (e: VirtualMachineError) {
                    throw e
                } catch (_: Throwable) {
                    null
                }
                val declaringClass = method?.declaringClass?.name
                if (!declaringClass.isNullOrEmpty()) {
                    return libraryForClass(declaringClass)
                }
            }
        }

        // 2. Locate the innermost (first) OkHttp RealCall across the full stack (so deep interceptor chains
        //    never miss it and nested synchronous calls inside interceptors/authenticators attribute to the
        //    inner call's issuer rather than the outer call's caller), then walk a bounded window of caller
        //    frames below it (subsequent RealCall frames are skipped as okhttp3. infrastructure). If RealCall
        //    is not on the stack, never fall back to frame 0 (which would blame interceptors above RealCall).
        val stack = stackProvider()
        var firstRealCallIdx = -1
        for (i in stack.indices) {
            val cls = stack[i].className
            if (cls == REAL_CALL_CLASS || cls.startsWith(REAL_CALL_INNER_PREFIX)) {
                firstRealCallIdx = i
                break
            }
        }
        if (firstRealCallIdx < 0) return null

        val startIndex = firstRealCallIdx + 1
        val endIndex = minOf(stack.size, startIndex + MAX_CALLER_FRAMES)
        for (i in startIndex until endIndex) {
            val cls = stack[i].className
            if (isInfrastructureClass(cls)) continue
            return libraryForClass(cls)
        }
        return null
    }

    internal fun isInfrastructureClass(className: String): Boolean {
        if (LibraryLookup.isOwnSdkClass(className)) return true
        for (i in INFRASTRUCTURE_PREFIXES.indices) {
            if (className.startsWith(INFRASTRUCTURE_PREFIXES[i])) return true
        }
        return false
    }

    private val INFRASTRUCTURE_PREFIXES = arrayOf(
        "okhttp3.",
        "okio.",
        "retrofit2.",
        "io.ktor.client.",
        "java.",
        "javax.",
        "sun.",
        "jdk.",
        "dalvik.",
        "libcore.",
        "com.android.internal.",
        "android.",
        "kotlin.",
        "kotlinx.coroutines.",
        "com.google.firebase.perf.network.",
        "io.sentry.okhttp.",
        "io.sentry.android.okhttp.",
        "com.newrelic.agent.android.",
    )
}

internal enum class PlanMode {
    PASSTHROUGH,
    APPEND_AUTO,
    STRIP_ONLY,
    STRIP_AND_APPEND,
}

internal class CachePlan(
    val mode: PlanMode,
    val keptIndices: IntArray?,
)

/**
 * Lightweight unmodifiable [RandomAccess] view appending a single tail interceptor to an immutable
 * `OkHttpClient.interceptors` list without copying elements.
 */
private class AppendedInterceptorList<T>(
    private val base: List<T>,
    private val tail: T,
) : AbstractList<T>(), RandomAccess {
    override val size: Int get() = base.size + 1

    override fun get(index: Int): T {
        val baseSize = base.size
        if (index < 0 || index > baseSize) {
            throw IndexOutOfBoundsException("Index $index out of bounds for length ${baseSize + 1}")
        }
        return if (index < baseSize) base[index] else tail
    }
}

/**
 * Lock-free-read, bounded, truly weak identity cache keyed by `OkHttpClient` reference identity.
 *
 * Every edge from this cache to the `OkHttpClient`, its `interceptors` list, and any materialized
 * result list is a [WeakReference], and the cached [CachePlan] holds only an enum and primitive
 * indices. Consequently, even an interceptor closing over its own `OkHttpClient` (or an Activity
 * owning that client) has no strong reference path from the cache and is collected on the next GC.
 *
 * Uses strict `===` identity via a small ephemeral [LookupKey] (never calls `OkHttpClient.equals`
 * or `hashCode`), verifies the original `interceptors` list identity, size, and `autoInterceptor`
 * identity on hit, and expunges GC'd clients via a [ReferenceQueue].
 */
private class ClientListCache(private val maxEntries: Int) {
    private val map = ConcurrentHashMap<IdentityKey, CacheEntry>()
    private val queue = ReferenceQueue<Any>()

    fun <T> get(client: Any, originalList: List<T>, autoInterceptor: Interceptor): List<T>? {
        val entry = map[LookupKey(client)] ?: return null
        if (
            entry.originalRef.get() === originalList &&
            entry.originalSize == originalList.size &&
            entry.autoInterceptor === autoInterceptor
        ) {
            @Suppress("UNCHECKED_CAST")
            val cached = entry.cachedResultRef?.get() as? List<T>
            if (cached != null) return cached
            val rematerialized = OkHttpAutoCapture.materialize(originalList, autoInterceptor, entry.plan)
            entry.cachedResultRef = WeakReference(rematerialized)
            return rematerialized
        }
        return null
    }

    fun put(
        client: Any,
        originalList: List<*>,
        autoInterceptor: Interceptor,
        plan: CachePlan,
        result: List<*>,
    ) {
        expungeStale()
        if (map.size >= maxEntries) {
            val it = map.keys.iterator()
            if (it.hasNext()) {
                map.remove(it.next())
            }
        }
        map[WeakIdentityKey(client, queue)] = CacheEntry(
            originalRef = WeakReference(originalList),
            originalSize = originalList.size,
            autoInterceptor = autoInterceptor,
            plan = plan,
            cachedResultRef = WeakReference(result),
        )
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

    private class CacheEntry(
        val originalRef: WeakReference<List<*>>,
        val originalSize: Int,
        val autoInterceptor: Interceptor,
        val plan: CachePlan,
        @Volatile var cachedResultRef: WeakReference<List<*>>?,
    )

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
