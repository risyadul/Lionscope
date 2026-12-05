package io.github.risyadul.lionscope

import java.lang.reflect.Method

/**
 * Zero-I/O, zero-Context bridge to the plugin-generated
 * `io.github.risyadul.lionscope.internal.LionscopeLibraries` table.
 *
 * Returns `null` (and reports [isAvailable] as `false`) when the Gradle plugin was not applied so
 * manual SDK setups pay zero lookup or stack-walk overhead.
 */
internal object LibraryLookup {
    private const val GENERATED_CLASS = "io.github.risyadul.lionscope.internal.LionscopeLibraries"
    private const val ROOT_PACKAGE = "io.github.risyadul.lionscope"

    private val libraryForClassMethod: Method? by lazy {
        try {
            Class.forName(GENERATED_CLASS).getMethod("libraryForClass", String::class.java)
        } catch (e: VirtualMachineError) {
            throw e
        } catch (_: Throwable) {
            null
        }
    }

    /** Test seam for deterministic unit tests without generating `LionscopeLibraries`. */
    @Volatile
    internal var resolverForTest: ((String) -> String?)? = null

    /** True when either a test resolver or the plugin-generated `LionscopeLibraries` class is present. */
    val isAvailable: Boolean
        get() = resolverForTest != null || libraryForClassMethod != null

    /**
     * Returns the owning external library coordinate (`group:artifact`) for [className], or `null` when
     * app-owned, unknown, or `LionscopeLibraries` is absent. Never throws except `VirtualMachineError`.
     */
    fun libraryForClass(className: String): String? {
        if (className.isEmpty()) return null
        val testResolver = resolverForTest
        if (testResolver != null) return testResolver(className)
        val method = libraryForClassMethod ?: return null
        return try {
            method.invoke(null, className) as? String
        } catch (e: VirtualMachineError) {
            throw e
        } catch (_: Throwable) {
            null
        }
    }

    /**
     * Matches `LionscopePackages.isOwnSdkClass`: true for Lionscope's own SDK root classes and `probe`,
     * `hooks`, `internal`, `gradle` subpackages, while keeping sibling packages like `.sample` and `.testapp`
     * attributable.
     */
    fun isOwnSdkClass(className: String): Boolean {
        if (!className.startsWith("$ROOT_PACKAGE.")) return false
        val rest = className.substring(ROOT_PACKAGE.length + 1)
        val nextDot = rest.indexOf('.')
        if (nextDot < 0) return true
        return when (rest.substring(0, nextDot)) {
            "probe", "hooks", "internal", "gradle" -> true
            else -> false
        }
    }
}
