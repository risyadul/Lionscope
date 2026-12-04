package io.github.risyadul.lionscope.gradle;

/**
 * Single source of truth for identifying Lionscope's own SDK packages and classes.
 *
 * <p>Matches classes directly in {@code io.github.risyadul.lionscope} plus its SDK subpackages
 * ({@code probe}, {@code hooks}, {@code internal}, {@code gradle}). Sibling packages such as
 * {@code io.github.risyadul.lionscope.sample} are intentionally NOT treated as Lionscope's own SDK
 * so that the sample application can be instrumented and verified normally.
 */
public final class LionscopePackages {

    /** Root Lionscope SDK package in dot notation. */
    public static final String ROOT_PACKAGE = "io.github.risyadul.lionscope";

    /** Root Lionscope SDK package in JVM internal slash notation (with trailing slash). */
    public static final String ROOT_INTERNAL_PREFIX = "io/github/risyadul/lionscope/";

    /** Root Lionscope SDK package in JVM type descriptor notation. */
    public static final String ROOT_DESCRIPTOR_PREFIX = "Lio/github/risyadul/lionscope/";

    /** Internal package where build-time generated Lionscope classes live. */
    public static final String INTERNAL_PACKAGE = ROOT_PACKAGE + ".internal";

    /** Hook runtime ABI package in JVM internal slash notation (with trailing slash). */
    public static final String HOOKS_INTERNAL_PREFIX = ROOT_INTERNAL_PREFIX + "hooks/";

    /** Probe runtime ABI package in JVM internal slash notation (with trailing slash). */
    public static final String PROBE_INTERNAL_PREFIX = ROOT_INTERNAL_PREFIX + "probe/";

    private LionscopePackages() {}

    /**
     * Returns {@code true} if the given dot-separated class name (e.g.
     * {@code io.github.risyadul.lionscope.LionscopeRuntime} or
     * {@code io.github.risyadul.lionscope.hooks.UrlHooks}) belongs to Lionscope's own SDK packages.
     *
     * @param className dot-separated fully qualified class name
     * @return {@code true} if the class must be excluded from instrumentation
     */
    public static boolean isOwnSdkClass(String className) {
        if (className == null || !className.startsWith(ROOT_PACKAGE + ".")) {
            return false;
        }
        String rest = className.substring(ROOT_PACKAGE.length() + 1);
        int nextDot = rest.indexOf('.');
        if (nextDot < 0) {
            return true;
        }
        return isOwnSdkSubpackage(rest.substring(0, nextDot));
    }

    /**
     * Returns {@code true} if the given JVM internal class name (e.g.
     * {@code io/github/risyadul/lionscope/probe/Probe}) belongs to Lionscope's own SDK packages.
     *
     * @param internalName slash-separated JVM internal class name
     * @return {@code true} if the class belongs to Lionscope's own SDK packages
     */
    public static boolean isOwnSdkInternalName(String internalName) {
        if (internalName == null || !internalName.startsWith(ROOT_INTERNAL_PREFIX)) {
            return false;
        }
        String rest = internalName.substring(ROOT_INTERNAL_PREFIX.length());
        int nextSlash = rest.indexOf('/');
        if (nextSlash < 0) {
            return true;
        }
        return isOwnSdkSubpackage(rest.substring(0, nextSlash));
    }

    /**
     * Returns {@code true} if the given JVM type descriptor (e.g.
     * {@code Lio/github/risyadul/lionscope/Lionscope;}) belongs to Lionscope's own SDK packages.
     *
     * @param typeDescriptor JVM type descriptor
     * @return {@code true} if the descriptor belongs to Lionscope's own SDK packages
     */
    public static boolean isOwnSdkDescriptor(String typeDescriptor) {
        if (typeDescriptor == null || !typeDescriptor.startsWith(ROOT_DESCRIPTOR_PREFIX)) {
            return false;
        }
        String rest = typeDescriptor.substring(ROOT_DESCRIPTOR_PREFIX.length());
        int nextSlash = rest.indexOf('/');
        if (nextSlash < 0) {
            return true;
        }
        return isOwnSdkSubpackage(rest.substring(0, nextSlash));
    }

    /**
     * Returns {@code true} if the given package name or prefix (e.g. from {@code lionscope.methods.deep}
     * or {@code lionscope.methods.include}) targets Lionscope's own SDK packages.
     *
     * @param packagePrefix dot-separated package name or prefix
     * @return {@code true} if the package targets Lionscope's own SDK packages
     */
    public static boolean isOwnSdkPackagePrefix(String packagePrefix) {
        if (packagePrefix == null) {
            return false;
        }
        String normalized = packagePrefix.trim();
        while (normalized.endsWith(".")) {
            normalized = normalized.substring(0, normalized.length() - 1);
        }
        if (normalized.equals(ROOT_PACKAGE)) {
            return true;
        }
        if (!normalized.startsWith(ROOT_PACKAGE + ".")) {
            return false;
        }
        String rest = normalized.substring(ROOT_PACKAGE.length() + 1);
        int nextDot = rest.indexOf('.');
        String subpackage = nextDot < 0 ? rest : rest.substring(0, nextDot);
        return isOwnSdkSubpackage(subpackage);
    }

    private static boolean isOwnSdkSubpackage(String subpackage) {
        return "probe".equals(subpackage)
                || "hooks".equals(subpackage)
                || "internal".equals(subpackage)
                || "gradle".equals(subpackage);
    }
}
