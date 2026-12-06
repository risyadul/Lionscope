package io.github.risyadul.lionscope

import android.util.Log
import io.github.risyadul.lionscope.probe.ComposeStatsTable
import io.github.risyadul.lionscope.probe.MethodLabelResolver
import io.github.risyadul.lionscope.probe.TimelineRecorder

/** Parsed display name and library attribution for one Compose `traceEventStart` `info` string. */
internal data class ComposableMeta(
    /** Wire-safe composable label (e.g. `io.github.risyadul.lionscope.sample.CatalogScreen (ComposeShopScreens.kt:45)`). */
    val name: String,
    /** Library label for `SdkSpan.lib` (`group:artifact`, app package, or null when unknown). */
    val spanLib: String?,
    /** Required library label for `MethodStatsRow.lib` (`group:artifact`, app package, `"app"`, or `"unknown"`). */
    val statsLib: String,
) {
    // Steady-state hot-path cache: avoids ConcurrentHashMap lookup in ComposeStatsTable on traceEventEnd.
    @Volatile
    internal var cachedStatsTable: ComposeStatsTable? = null

    @Volatile
    internal var cachedStatsEntry: ComposeStatsTable.Entry? = null
}

/**
 * Pure parser for Compose compiler trace-marker `info` strings (zero Compose imports, testable without Compose).
 *
 * <p>Compose compiler 1.3.0+ emits strings like:
 * - `io.github.risyadul.lionscope.sample.CatalogScreen (ComposeShopScreens.kt:45)`
 * - `io.github.risyadul.lionscope.sample.CatalogScreen.<anonymous>.<anonymous> (ComposeShopScreens.kt:50)`
 * - `androidx.compose.material3.Button (Button.kt:121)`
 */
internal object ComposeTraceParser {
    private const val APP_FALLBACK_LIB = "app"

    fun parse(
        key: Int,
        info: String?,
        appPackage: String?,
        libraryForClass: (String) -> String? = LibraryLookup::libraryForClass,
        isLibraryLookupAvailable: () -> Boolean = { LibraryLookup.isAvailable },
    ): ComposableMeta {
        val fallback = "composable#$key"
        val cleaned = WireText.clean(info, MAX_SPAN_NAME_CHARS)
        if (cleaned == null) {
            return ComposableMeta(
                name = fallback,
                spanLib = null,
                statsLib = MethodLabelResolver.UNKNOWN_LIBRARY,
            )
        }
        val symbol = extractSymbol(cleaned)
        val normalizedApp = appPackage?.takeIf { it.isNotBlank() }
        val externalLib = if (symbol.isNotEmpty()) {
            WireText.clean(libraryForClass(symbol), MAX_LIB_NAME_CHARS)
        } else {
            null
        }
        val spanLib: String?
        val statsLib: String
        when {
            externalLib != null -> {
                spanLib = externalLib
                statsLib = externalLib
            }
            normalizedApp != null && isUnderPackage(symbol, normalizedApp) -> {
                spanLib = normalizedApp
                statsLib = normalizedApp
            }
            symbol.isNotEmpty() && isLibraryLookupAvailable() -> {
                // With LionscopeLibraries present, classes outside external coordinates belong to the app / local modules.
                spanLib = normalizedApp
                statsLib = normalizedApp ?: APP_FALLBACK_LIB
            }
            else -> {
                spanLib = null
                statsLib = MethodLabelResolver.UNKNOWN_LIBRARY
            }
        }
        return ComposableMeta(name = cleaned, spanLib = spanLib, statsLib = statsLib)
    }

    /**
     * Cache-miss fallback used after the metadata cache reaches its entry cap: sanitizes [info] for wire safety
     * without invoking reflective [LibraryLookup.libraryForClass] on the main thread.
     */
    fun parseWithoutLibraryLookup(
        key: Int,
        info: String?,
        appPackage: String?,
    ): ComposableMeta {
        val fallback = "composable#$key"
        val cleaned = WireText.clean(info, MAX_SPAN_NAME_CHARS)
            ?: return ComposableMeta(
                name = fallback,
                spanLib = null,
                statsLib = MethodLabelResolver.UNKNOWN_LIBRARY,
            )
        val symbol = extractSymbol(cleaned)
        val normalizedApp = appPackage?.takeIf { it.isNotBlank() }
        return if (normalizedApp != null && isUnderPackage(symbol, normalizedApp)) {
            ComposableMeta(name = cleaned, spanLib = normalizedApp, statsLib = normalizedApp)
        } else {
            ComposableMeta(name = cleaned, spanLib = null, statsLib = MethodLabelResolver.UNKNOWN_LIBRARY)
        }
    }

    /** Extracts the qualified composable symbol before `" ("` (e.g. `androidx.compose.material3.Button`). */
    internal fun extractSymbol(cleanedInfo: String): String {
        val paren = cleanedInfo.indexOf(" (")
        val head = if (paren > 0) cleanedInfo.substring(0, paren) else cleanedInfo
        val trimmed = head.trim()
        // Reject bare non-qualified location strings like "(Foo.kt:12)" or single tokens without a package separator.
        return if (trimmed.indexOf('.') > 0) trimmed else ""
    }

    private fun isUnderPackage(symbol: String, packageName: String): Boolean =
        symbol == packageName ||
            (symbol.length > packageName.length &&
                symbol.startsWith(packageName) &&
                symbol[packageName.length] == '.')
}

/**
 * Runtime-detected setup for Compose composition tracing (`Composer.setTracer`, ADR 0005).
 *
 * <p>Holds zero `androidx.compose.*` imports so apps without Compose never load Compose-linked bytecode.
 * Only installs when Compose runtime 1.2.0+ (`Composer` + `CompositionTracer`) is present on the classpath.
 */
internal object ComposeTracerSupport {
    private const val COMPOSER_CLASS = "androidx.compose.runtime.Composer"
    private const val TRACER_CLASS = "androidx.compose.runtime.CompositionTracer"

    @Volatile
    var installed: Boolean = false
        private set

    @Volatile
    private var frameBoundaryReset: (() -> Unit)? = null

    /**
     * Installs Lionscope's `CompositionTracer` via `Composer.setTracer` when Compose runtime is present.
     * Returns `true` if the tracer is installed, `false` when Compose is absent or the internal API is unavailable.
     * Never throws except `VirtualMachineError`.
     */
    @Synchronized
    fun install(
        appPackage: String?,
        recorder: TimelineRecorder = TimelineRecorder.shared,
        classExists: (String) -> Boolean = ::defaultClassExists,
        libraryForClass: (String) -> String? = LibraryLookup::libraryForClass,
        isLibraryLookupAvailable: () -> Boolean = { LibraryLookup.isAvailable },
        mainScheduler: MainScheduler? = null,
        onWarning: (String) -> Unit = ::logWarnSafely,
    ): Boolean {
        if (installed) return true
        if (!classExists(COMPOSER_CLASS) || !classExists(TRACER_CLASS)) return false
        return try {
            val tracer = ComposeTracerInstaller.install(
                appPackage = appPackage,
                recorder = recorder,
                libraryForClass = libraryForClass,
                isLibraryLookupAvailable = isLibraryLookupAvailable,
                mainScheduler = mainScheduler,
                onWarning = onWarning,
            )
            frameBoundaryReset = tracer::onMainThreadFrameBoundary
            installed = true
            true
        } catch (e: VirtualMachineError) {
            throw e
        } catch (e: LinkageError) {
            onWarning("Lionscope Compose tracing unavailable: ${e.javaClass.simpleName}")
            false
        } catch (e: RuntimeException) {
            onWarning("Lionscope Compose tracing unavailable: ${e.javaClass.simpleName}")
            false
        }
    }

    /**
     * Called from a top-level main-thread Looper dispatch (outside any composable call stack) to unwind any stale
     * Compose frames left behind by an aborted composition that threw and recovered (e.g. Live Edit error recovery).
     */
    fun onMainThreadFrameBoundary() {
        frameBoundaryReset?.invoke()
    }

    /** Tests only: forget installation state so another test can install cleanly. */
    @Synchronized
    internal fun resetForTesting() {
        installed = false
        frameBoundaryReset = null
    }

    private fun defaultClassExists(name: String): Boolean = try {
        Class.forName(name, false, ComposeTracerSupport::class.java.classLoader)
        true
    } catch (_: ClassNotFoundException) {
        false
    } catch (_: LinkageError) {
        false
    }

    internal fun logWarnSafely(message: String) {
        try {
            Log.w(LOG_TAG, message)
        } catch (_: Throwable) {
            // Non-Android JVM test or logging unavailable.
        }
    }
}
