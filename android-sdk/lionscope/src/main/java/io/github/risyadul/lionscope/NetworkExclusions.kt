package io.github.risyadul.lionscope

import java.io.IOException
import java.io.InterruptedIOException
import java.net.ConnectException
import java.net.NoRouteToHostException
import java.net.PortUnreachableException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.util.Collections
import java.util.Locale

/**
 * Shared network exclusion and caller-inspection helpers for both OkHttp and `HttpURLConnection` auto-capture
 * (ADR 0005). Keeps zero OkHttp references so apps without OkHttp never load OkHttp classes, reads
 * plugin-generated `LionscopeBuildInfo` lazily by class name with zero I/O, and delegates library/own-SDK
 * classification to [LibraryLookup].
 */
internal object NetworkExclusions {

    private const val BUILD_INFO_CLASS = "io.github.risyadul.lionscope.internal.LionscopeBuildInfo"
    private const val FIELD_EXCLUDE_HOSTS = "NETWORK_EXCLUDE_HOSTS"
    private const val FIELD_EXCLUDE_PACKAGES = "NETWORK_EXCLUDE_PACKAGES"

    private val cachedBuildExcludedHosts: Set<String> by lazy {
        normalizeHostPatterns(readBuildInfoLines(FIELD_EXCLUDE_HOSTS))
    }

    private val cachedBuildExcludedPackages: Set<String> by lazy {
        normalizePackagePrefixes(readBuildInfoLines(FIELD_EXCLUDE_PACKAGES))
    }

    /** Host patterns from `lionscope { network { excludeHosts(...) } }` baked into `LionscopeBuildInfo`. */
    fun buildExcludedHosts(): Set<String> = cachedBuildExcludedHosts

    /** Package prefixes from `lionscope { network { excludePackages(...) } }` baked into `LionscopeBuildInfo`. */
    fun buildExcludedPackages(): Set<String> = cachedBuildExcludedPackages

    /** Resolves the third-party Maven coordinate (`group:artifact`) owning [className], or null if app/unknown. */
    fun resolveLibraryForClass(className: String?): String? {
        if (className.isNullOrEmpty()) return null
        return LibraryLookup.libraryForClass(className)?.takeIf { it.isNotEmpty() }
    }

    fun normalizePackagePrefixes(raw: Collection<String>): Set<String> {
        if (raw.isEmpty()) return emptySet()
        val out = LinkedHashSet<String>(raw.size)
        for (entry in raw) {
            var trimmed = entry.trim()
            while (trimmed.endsWith(".")) {
                trimmed = trimmed.substring(0, trimmed.length - 1)
            }
            if (trimmed.isNotEmpty()) out.add(trimmed)
        }
        return if (out.isEmpty()) emptySet() else Collections.unmodifiableSet(out)
    }

    fun normalizeHostPatterns(raw: Collection<String>): Set<String> {
        if (raw.isEmpty()) return emptySet()
        val out = LinkedHashSet<String>(raw.size)
        for (entry in raw) {
            val normalized = normalizeHost(entry)
            if (normalized.isNotEmpty()) out.add(normalized)
        }
        return if (out.isEmpty()) emptySet() else Collections.unmodifiableSet(out)
    }

    /** True when [className] equals or sits beneath any dot-separated prefix in [excludedPackages]. */
    fun isPackageExcluded(className: String?, excludedPackages: Set<String>): Boolean {
        if (className.isNullOrEmpty() || excludedPackages.isEmpty()) return false
        val normalized = if ('/' in className) className.replace('/', '.') else className
        for (prefix in excludedPackages) {
            if (normalized == prefix || (normalized.length > prefix.length && normalized.startsWith(prefix) && normalized[prefix.length] == '.')) {
                return true
            }
        }
        return false
    }

    /**
     * True when [host] matches any pattern in [excludedHosts] (case-insensitive exact host match, or wildcard
     * subdomain match via `*.example.com` / `.example.com`).
     */
    fun isHostExcluded(host: String?, excludedHosts: Set<String>): Boolean {
        if (host.isNullOrEmpty() || excludedHosts.isEmpty()) return false
        val normalized = normalizeHost(host)
        if (normalized.isEmpty()) return false
        for (pattern in excludedHosts) {
            if (normalized == pattern) return true
            if (pattern.startsWith("*.")) {
                val suffix = pattern.substring(1) // ".example.com"
                if (normalized.length > suffix.length && normalized.endsWith(suffix)) return true
            } else if (pattern.startsWith(".")) {
                if (normalized.length > pattern.length && normalized.endsWith(pattern)) return true
            }
        }
        return false
    }

    /**
     * Returns true for Lionscope's own SDK classes (`io.github.risyadul.lionscope.<TopLevel>`, `probe.*`,
     * `hooks.*`, `internal.*`, `gradle.*`), while allowing sibling sample/testapp packages.
     */
    fun isOwnSdkClassName(className: String): Boolean = LibraryLookup.isOwnSdkClass(className)

    /**
     * Finds the first app or third-party library class on [stackTrace], skipping JVM/Android runtime frames,
     * Lionscope's own SDK frames, `kotlin.io.*` (`URL.readText()`), and optionally `okhttp3.*` / `okio.*`.
     */
    fun findCallerClassName(stackTrace: Array<StackTraceElement>, skipOkHttp: Boolean = false): String? {
        for (frame in stackTrace) {
            val name = frame.className
            if (shouldSkipFrame(name, skipOkHttp)) continue
            return name
        }
        return null
    }

    private fun shouldSkipFrame(className: String, skipOkHttp: Boolean): Boolean {
        if (isOwnSdkClassName(className)) return true
        if (className.startsWith("java.") ||
            className.startsWith("javax.") ||
            className.startsWith("sun.") ||
            className.startsWith("jdk.") ||
            className.startsWith("dalvik.") ||
            className.startsWith("com.android.okhttp.") ||
            className.startsWith("com.android.org.") ||
            className.startsWith("org.apache.harmony.") ||
            className.startsWith("kotlin.io.")
        ) {
            return true
        }
        if (skipOkHttp && (className.startsWith("okhttp3.") || className.startsWith("okio."))) {
            return true
        }
        return false
    }

    private fun normalizeHost(raw: String): String {
        var host = raw.trim().lowercase(Locale.ROOT)
        if (host.startsWith("[") && host.endsWith("]") && host.length > 2) {
            host = host.substring(1, host.length - 1)
        }
        while (host.endsWith(".")) {
            host = host.substring(0, host.length - 1)
        }
        return host
    }

    private fun readBuildInfoLines(fieldName: String): List<String> {
        return try {
            val cls = Class.forName(BUILD_INFO_CLASS)
            val raw = cls.getField(fieldName).get(null) as? String ?: return emptyList()
            if (raw.isEmpty()) emptyList() else raw.split('\n')
        } catch (t: Throwable) {
            if (isFatal(t)) throw t
            emptyList()
        }
    }
}

/**
 * Shared HTTP failure classification (`timeout`, `connection`, `canceled`, or `io`) used by both OkHttp and
 * `HttpURLConnection` capture without referencing OkHttp types.
 */
internal object HttpFailures {
    /** Snapshot a bounded message; the link-thread encoder applies the negotiated policy and wire limit. */
    private const val MAX_RAW_FAILURE_CHARS = 1024

    fun failureOf(e: Throwable, canceled: Boolean): HttpFailure {
        val kind = when {
            e is SocketTimeoutException || (e is InterruptedIOException && e.message == "timeout") ->
                HttpFailureKind.TIMEOUT
            canceled || (e is IOException && e.message == "Canceled") -> HttpFailureKind.CANCELED
            e is ConnectException || e is UnknownHostException || e is NoRouteToHostException ||
                e is PortUnreachableException -> HttpFailureKind.CONNECTION
            else -> HttpFailureKind.IO
        }
        val name = e.javaClass.simpleName.ifEmpty { e.javaClass.name }
        val text = e.message?.let { capLength(it, MAX_RAW_FAILURE_CHARS) }
        val message = text?.let { "$name: $it" } ?: name
        return HttpFailure(kind, capLength(message, MAX_RAW_FAILURE_CHARS))
    }
}
