package io.github.risyadul.lionscope.probe

import android.util.Log
import io.github.risyadul.lionscope.LOG_TAG
import java.util.Locale

/**
 * Bounded per-package call summary emitted on the recorder's sender thread at session end (ADR 0005).
 *
 * <p>Ranks the hottest probed packages by call count, reports the warm-JIT instrumentation overhead lower bound
 * ("at least"), and suggests {@code lionscope { methods { exclude.add("...") } }} entries for noisy third-party
 * packages. Never runs on the probe hot path or the main thread.
 */
internal data class HotPackageEntry(
    val packagePrefix: String,
    val library: String?,
    val isApp: Boolean,
    val calls: Long,
    val totalNs: Long,
)

internal data class HotPackageReport(
    val scopeName: String?,
    val totalCalls: Long,
    val untrackedCalls: Long,
    val unresolvedCalls: Long,
    val probeNsPerCall: Double?,
    val overheadLowerBoundMs: Double?,
    val topPackages: List<HotPackageEntry>,
    val suggestedExcludes: List<String>,
    val labelTableTruncated: Boolean = false,
) {
    /** Formats concise, bounded lines suitable for `Log.i("Lionscope", ...)` and Lionscope's logcat capture. */
    fun formatLines(): List<String> {
        val lines = ArrayList<String>(topPackages.size + suggestedExcludes.size + 4)
        val header = StringBuilder("Hot-package report (session end")
        if (!scopeName.isNullOrBlank()) {
            header.append(", scope=").append(scopeName)
        }
        header.append(", calls=").append(totalCalls)
        if (untrackedCalls > 0L) {
            header.append(", untracked=").append(untrackedCalls)
        }
        if (unresolvedCalls > 0L) {
            header.append(", unresolved=").append(unresolvedCalls)
        }
        if (labelTableTruncated) {
            header.append(", labelTable=truncated")
        }
        if (overheadLowerBoundMs != null && probeNsPerCall != null && probeNsPerCall > 0.0) {
            header.append(", overhead: at least ")
                .append(formatMs(overheadLowerBoundMs))
                .append(" at ")
                .append(formatNs(probeNsPerCall))
                .append(" ns/call warm-JIT lower bound")
        }
        header.append("):")
        lines.add(header.toString())

        for ((index, entry) in topPackages.withIndex()) {
            val pct = if (totalCalls > 0L) (entry.calls * 100.0) / totalCalls else 0.0
            val totalMs = entry.totalNs / 1_000_000.0
            val libTag = when {
                entry.isApp -> " [app]"
                !entry.library.isNullOrBlank() -> " [${entry.library}]"
                else -> ""
            }
            lines.add(
                String.format(
                    Locale.US,
                    "  %2d. %d calls (%.1f%%, %s) %s%s",
                    index + 1,
                    entry.calls,
                    pct,
                    formatMs(totalMs),
                    entry.packagePrefix,
                    libTag,
                ),
            )
        }

        if (suggestedExcludes.isNotEmpty()) {
            lines.add("Suggested skip entries (lionscope { methods { ... } }):")
            for (pkg in suggestedExcludes) {
                lines.add("  exclude.add(\"$pkg\")")
            }
        }
        return lines
    }

    companion object {
        const val MAX_TRACKED_PACKAGES = 1_024
        const val MAX_REPORT_PACKAGES = 10
        const val MAX_SUGGESTED_EXCLUDES = 5
        const val SUGGEST_MIN_CALLS = 1_000L
        const val SUGGEST_MIN_SHARE_CALLS_FLOOR = 500L
        const val SUGGEST_MIN_SHARE = 0.10
        const val OTHER_BUCKET = "<other>"
        const val DEFAULT_PACKAGE_BUCKET = "(default)"

        private val THREE_SEGMENT_ROOTS = setOf(
            "com",
            "org",
            "androidx",
            "io",
            "net",
            "android",
            "java",
            "javax",
            "kotlin",
            "kotlinx",
        )

        private val FOUR_SEGMENT_PREFIXES = setOf(
            "com.google.android.",
        )

        /** Default `Log.i` sink; replaceable in unit tests to verify logcat emission under [LOG_TAG]. */
        @Volatile
        internal var logInfoSink: (tag: String, message: String) -> Int = Log::i

        /** Emits [report] to Android logcat under tag [LOG_TAG] (`Log.i`), containing any logging failure. */
        fun logToLogcat(report: HotPackageReport) {
            logToLogcat(report, logInfoSink)
        }

        internal fun logToLogcat(report: HotPackageReport, sink: (tag: String, message: String) -> Int) {
            try {
                for (line in report.formatLines()) {
                    sink(LOG_TAG, line)
                }
            } catch (_: Throwable) {
                // Non-Android JVM test or logging unavailable.
            }
        }

        /**
         * Extracts a normalized 2- or 3-segment package prefix from a method label such as
         * `com.contentsquare.core.Tracker$Helper.track(Ljava/lang/String;)V`.
         */
        fun extractPackageBucket(methodLabel: String): String {
            if (methodLabel.isBlank()) return DEFAULT_PACKAGE_BUCKET
            val paren = methodLabel.indexOf('(')
            val withoutDesc = if (paren >= 0) methodLabel.substring(0, paren) else methodLabel
            val methodDot = withoutDesc.lastIndexOf('.')
            if (methodDot <= 0) return DEFAULT_PACKAGE_BUCKET
            val className = withoutDesc.substring(0, methodDot)
            val classDot = className.lastIndexOf('.')
            if (classDot <= 0) return DEFAULT_PACKAGE_BUCKET
            val pkg = className.substring(0, classDot)
            if (pkg.isEmpty()) return DEFAULT_PACKAGE_BUCKET
            val firstDot = pkg.indexOf('.')
            if (firstDot < 0) return pkg
            val firstSeg = pkg.substring(0, firstDot)
            val maxSegments = when {
                FOUR_SEGMENT_PREFIXES.any { pkg.startsWith(it) } -> 4
                firstSeg in THREE_SEGMENT_ROOTS -> 3
                else -> 2
            }
            var segCount = 1
            var idx = firstDot
            while (idx >= 0) {
                if (segCount == maxSegments) {
                    return pkg.substring(0, idx)
                }
                idx = pkg.indexOf('.', idx + 1)
                segCount++
            }
            return pkg
        }

        private fun formatMs(ms: Double): String {
            if (!ms.isFinite() || ms <= 0.0) return "0.00 ms"
            return when {
                ms >= 1000.0 -> String.format(Locale.US, "%.2f s", ms / 1000.0)
                ms >= 10.0 -> String.format(Locale.US, "%.1f ms", ms)
                else -> String.format(Locale.US, "%.2f ms", ms)
            }
        }

        private fun formatNs(ns: Double): String {
            if (!ns.isFinite() || ns <= 0.0) return "0"
            return if (ns >= 100.0) {
                String.format(Locale.US, "%.1f", ns)
            } else {
                String.format(Locale.US, "%.2f", ns)
            }
        }
    }
}

/**
 * Sender-thread-only accumulator for session-wide per-package call counts (never touched on the probe hot path).
 */
internal class HotPackageAccumulator(
    private val maxTrackedPackages: Int = HotPackageReport.MAX_TRACKED_PACKAGES,
) {
    private class MutableBucket(
        val packagePrefix: String,
        var library: String?,
        var appCalls: Long = 0L,
        var libraryCalls: Long = 0L,
        var totalNs: Long = 0L,
    ) {
        val calls: Long
            get() = appCalls + libraryCalls

        val isApp: Boolean
            get() = packagePrefix != HotPackageReport.OTHER_BUCKET &&
                ((library == null && appCalls > 0L) || appCalls > libraryCalls)
    }

    private val buckets = HashMap<String, MutableBucket>(64)
    private var totalCalls: Long = 0L
    private var untrackedCalls: Long = 0L
    private var unresolvedCalls: Long = 0L

    fun isEmpty(): Boolean = totalCalls == 0L

    fun clear() {
        buckets.clear()
        totalCalls = 0L
        untrackedCalls = 0L
        unresolvedCalls = 0L
    }

    fun record(
        methodId: Int,
        deltaCount: Long,
        deltaTotalNs: Long,
        resolver: MethodLabelResolver?,
        appPackage: String?,
    ) {
        if (deltaCount <= 0L) return
        val clampedNs = deltaTotalNs.coerceAtLeast(0L)
        totalCalls += deltaCount
        val resolved = resolver?.resolve(methodId)
        if (resolved == null) {
            unresolvedCalls += deltaCount
            return
        }
        val pkg = HotPackageReport.extractPackageBucket(resolved.label)
        val rawLib = resolved.lib?.takeIf { it.isNotBlank() }
        val isApp = isAppAttribution(pkg, rawLib, appPackage)
        addToBucket(
            pkg = pkg,
            library = if (isApp) null else rawLib,
            appCalls = if (isApp) deltaCount else 0L,
            libraryCalls = if (isApp) 0L else deltaCount,
            totalNs = clampedNs,
        )
    }

    fun addUntracked(deltaUntracked: Long) {
        if (deltaUntracked <= 0L) return
        untrackedCalls += deltaUntracked
        totalCalls += deltaUntracked
    }

    fun mergeFrom(other: HotPackageAccumulator) {
        if (other.totalCalls == 0L) return
        totalCalls += other.totalCalls
        untrackedCalls += other.untrackedCalls
        unresolvedCalls += other.unresolvedCalls
        for (bucket in other.buckets.values) {
            addToBucket(
                pkg = bucket.packagePrefix,
                library = bucket.library,
                appCalls = bucket.appCalls,
                libraryCalls = bucket.libraryCalls,
                totalNs = bucket.totalNs,
            )
        }
    }

    fun buildReport(
        probeNsPerCall: Double?,
        scopeName: String?,
        maxReportPackages: Int = HotPackageReport.MAX_REPORT_PACKAGES,
        maxSuggestedExcludes: Int = HotPackageReport.MAX_SUGGESTED_EXCLUDES,
        labelTableTruncated: Boolean = false,
    ): HotPackageReport? {
        if (totalCalls <= 0L) return null
        val sorted = buckets.values
            .map { bucket ->
                val isAppBucket = bucket.isApp
                HotPackageEntry(
                    packagePrefix = bucket.packagePrefix,
                    library = if (isAppBucket) null else bucket.library,
                    isApp = isAppBucket,
                    calls = bucket.calls,
                    totalNs = bucket.totalNs,
                )
            }
            .sortedWith(
                compareByDescending<HotPackageEntry> { it.calls }
                    .thenByDescending { it.totalNs }
                    .thenBy { it.packagePrefix },
            )
        val top = if (sorted.size <= maxReportPackages) sorted else sorted.subList(0, maxReportPackages)

        val suggested = ArrayList<String>(maxSuggestedExcludes)
        for (entry in sorted) {
            if (suggested.size >= maxSuggestedExcludes) break
            if (entry.isApp) continue
            if (entry.packagePrefix == HotPackageReport.OTHER_BUCKET ||
                entry.packagePrefix == HotPackageReport.DEFAULT_PACKAGE_BUCKET
            ) {
                continue
            }
            val meetsCount = entry.calls >= HotPackageReport.SUGGEST_MIN_CALLS
            val meetsShare = totalCalls >= HotPackageReport.SUGGEST_MIN_SHARE_CALLS_FLOOR &&
                (entry.calls.toDouble() / totalCalls.toDouble()) >= HotPackageReport.SUGGEST_MIN_SHARE
            if (meetsCount || meetsShare) {
                suggested.add(entry.packagePrefix)
            }
        }

        val validNs = probeNsPerCall?.takeIf { it.isFinite() && it > 0.0 }
        val lowerBoundMs = validNs?.let { (totalCalls.toDouble() * it) / 1_000_000.0 }

        return HotPackageReport(
            scopeName = scopeName,
            totalCalls = totalCalls,
            untrackedCalls = untrackedCalls,
            unresolvedCalls = unresolvedCalls,
            probeNsPerCall = validNs,
            overheadLowerBoundMs = lowerBoundMs,
            topPackages = top,
            suggestedExcludes = suggested,
            labelTableTruncated = labelTableTruncated,
        )
    }

    private fun addToBucket(
        pkg: String,
        library: String?,
        appCalls: Long,
        libraryCalls: Long,
        totalNs: Long,
    ) {
        val existing = buckets[pkg]
        if (existing != null) {
            existing.appCalls += appCalls
            existing.libraryCalls += libraryCalls
            existing.totalNs += totalNs
            if (existing.library == null && library != null && pkg != HotPackageReport.OTHER_BUCKET) {
                existing.library = library
            }
            return
        }
        val key = if (buckets.size >= maxTrackedPackages) HotPackageReport.OTHER_BUCKET else pkg
        val target = buckets[key]
        if (target != null) {
            target.appCalls += appCalls
            target.libraryCalls += libraryCalls
            target.totalNs += totalNs
        } else {
            val isOther = key == HotPackageReport.OTHER_BUCKET
            buckets[key] = MutableBucket(
                packagePrefix = key,
                library = if (isOther) null else library,
                appCalls = appCalls,
                libraryCalls = libraryCalls,
                totalNs = totalNs,
            )
        }
    }

    private fun isAppAttribution(pkg: String, rawLib: String?, appPackage: String?): Boolean {
        if (rawLib == null || rawLib == "app") return true
        if (rawLib == MethodLabelResolver.UNKNOWN_LIBRARY) return false
        if (!appPackage.isNullOrBlank()) {
            if (rawLib == appPackage || rawLib.startsWith("$appPackage.")) return true
            if (pkg == appPackage || pkg.startsWith("$appPackage.")) return true
        }
        return false
    }
}
