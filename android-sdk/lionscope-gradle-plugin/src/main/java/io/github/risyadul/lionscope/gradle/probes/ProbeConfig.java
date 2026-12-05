package io.github.risyadul.lionscope.gradle.probes;

import io.github.risyadul.lionscope.gradle.LibraryTable;
import io.github.risyadul.lionscope.gradle.LionscopePackages;
import io.github.risyadul.lionscope.gradle.MethodScope;
import io.github.risyadul.lionscope.gradle.MethodsOptions;
import java.util.Collection;
import java.util.Collections;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;

/**
 * Immutable method-probe configuration and package classification policy (ADR 0005).
 *
 * <p>In issue #83, method probes activate only when {@link MethodScope#ALL} is selected; {@link MethodScope#EXTENDED}
 * and {@link MethodScope#BOUNDARY} stay a no-op until issue #84 lands behind the overhead gate.
 *
 * <p>Precedence for a class under {@link MethodScope#ALL}:
 * <ol>
 *   <li>Lionscope's own SDK packages ({@link LionscopePackages#isOwnSdkClass(String)}) are NEVER probed.</li>
 *   <li>{@code exclude} prefixes always skip the class.</li>
 *   <li>{@code deep} prefixes opt skipped packages into full coarse-clock ({@link ProbeClock#COARSE}) probing
 *       (never Lionscope's own packages).</li>
 *   <li>The ADR base runtime skip list ({@code java.}, {@code javax.}, {@code sun.}, {@code kotlin.},
 *       {@code kotlinx.coroutines.}, {@code androidx.compose.runtime.}, {@code androidx.collection.}) skips
 *       the class unless opted in via {@code deep}.</li>
 *   <li>{@code include} prefixes probe matching classes on the precise clock ({@link ProbeClock#PRECISE}).</li>
 *   <li>App and local-module classes (absent from {@link LibraryTable}) use {@link ProbeClock#PRECISE};
 *       external library classes use {@link ProbeClock#COARSE}.</li>
 * </ol>
 */
public final class ProbeConfig {

    /** Maximum bytecode instruction count allowed for probed methods (64 KiB JVM method limit guard). */
    public static final int DEFAULT_MAX_INSTRUCTIONS = 8000;

    /** Hot language/runtime packages skipped in every scope unless explicitly opted into {@code methods.deep}. */
    public static final List<String> BASE_SKIP_PREFIXES = List.of(
            "java",
            "javax",
            "sun",
            "kotlin",
            "kotlinx.coroutines",
            "androidx.compose.runtime",
            "androidx.collection");

    private final MethodScope scope;
    private final Set<String> include;
    private final Set<String> exclude;
    private final Set<String> deep;
    private final int trivialMaxInstructions;
    private final int maxInstructions;
    private final boolean skipComposable;
    private final LibraryTable libraryTable;

    /**
     * Creates an immutable probe configuration snapshot.
     *
     * @param scope configured method scope
     * @param include explicitly included package prefixes (precise clock)
     * @param exclude explicitly excluded package prefixes (always skipped)
     * @param deep skipped package prefixes opted into full coarse-clock probing
     * @param trivialMaxInstructions maximum real instruction count for invoke-free trivial methods to skip
     * @param maxInstructions maximum real instruction count allowed for probed methods
     * @param skipComposable whether methods taking {@code androidx.compose.runtime.Composer} are skipped
     * @param libraryTable resolved external library table for distinguishing app vs external library classes
     */
    public ProbeConfig(
            MethodScope scope,
            Collection<String> include,
            Collection<String> exclude,
            Collection<String> deep,
            int trivialMaxInstructions,
            int maxInstructions,
            boolean skipComposable,
            LibraryTable libraryTable) {
        this.scope = scope == null ? MethodScope.EXTENDED : scope;
        this.include = normalizePrefixes(include, true);
        this.exclude = normalizePrefixes(exclude, false);
        this.deep = normalizePrefixes(deep, true);
        this.trivialMaxInstructions = Math.max(0, trivialMaxInstructions);
        this.maxInstructions = maxInstructions <= 0 ? DEFAULT_MAX_INSTRUCTIONS : maxInstructions;
        this.skipComposable = skipComposable;
        this.libraryTable = libraryTable == null ? LibraryTable.empty() : libraryTable;
    }

    /**
     * Creates a default {@link MethodScope#ALL} probe configuration with ADR 0005 defaults.
     *
     * @param libraryTable resolved external library table (or {@code null} for empty)
     * @return probe configuration for {@code all} scope
     */
    public static ProbeConfig allDefaults(LibraryTable libraryTable) {
        return new ProbeConfig(
                MethodScope.ALL,
                Collections.emptySet(),
                Collections.emptySet(),
                Collections.emptySet(),
                MethodsOptions.DEFAULT_TRIVIAL_MAX_INSTRUCTIONS,
                DEFAULT_MAX_INSTRUCTIONS,
                true,
                libraryTable);
    }

    /** @return configured method scope */
    public MethodScope getScope() {
        return scope;
    }

    /** @return normalized included package prefixes */
    public Set<String> getInclude() {
        return include;
    }

    /** @return normalized excluded package prefixes */
    public Set<String> getExclude() {
        return exclude;
    }

    /** @return normalized deep-probed package prefixes */
    public Set<String> getDeep() {
        return deep;
    }

    /** @return maximum instruction count for invoke-free trivial methods skipped by probes */
    public int getTrivialMaxInstructions() {
        return trivialMaxInstructions;
    }

    /** @return maximum instruction count allowed for probed methods */
    public int getMaxInstructions() {
        return maxInstructions;
    }

    /** @return {@code true} when {@code @Composable} methods (descriptor containing {@code Composer}) are skipped */
    public boolean isSkipComposable() {
        return skipComposable;
    }

    /** @return resolved external library table */
    public LibraryTable getLibraryTable() {
        return libraryTable;
    }

    /**
     * Returns whether method probe injection is active for this configuration.
     *
     * @return {@code true} only for {@link MethodScope#ALL} in issue #83
     */
    public boolean isProbePassActive() {
        return scope == MethodScope.ALL;
    }

    /**
     * Determines which {@link ProbeClock} applies to a class (dot-separated fully qualified class name).
     *
     * @param dotClassName dot-separated class name (e.g. {@code com.example.app.HomeActivity})
     * @return {@link ProbeClock#NONE}, {@link ProbeClock#PRECISE}, or {@link ProbeClock#COARSE}
     */
    public ProbeClock resolveClock(String dotClassName) {
        if (dotClassName == null || dotClassName.isEmpty() || LionscopePackages.isOwnSdkClass(dotClassName)) {
            return ProbeClock.NONE;
        }
        if (!isProbePassActive()) {
            return ProbeClock.NONE;
        }
        if (matchesAnyPrefix(dotClassName, exclude)) {
            return ProbeClock.NONE;
        }
        if (matchesAnyPrefix(dotClassName, deep)) {
            return ProbeClock.COARSE;
        }
        if (matchesAnyPrefix(dotClassName, BASE_SKIP_PREFIXES)) {
            return ProbeClock.NONE;
        }
        if (matchesAnyPrefix(dotClassName, include)) {
            return ProbeClock.PRECISE;
        }
        return libraryTable.lookupClass(dotClassName) == null ? ProbeClock.PRECISE : ProbeClock.COARSE;
    }

    static boolean matchesAnyPrefix(String dotClassName, Collection<String> normalizedPrefixes) {
        if (normalizedPrefixes == null || normalizedPrefixes.isEmpty()) {
            return false;
        }
        for (String prefix : normalizedPrefixes) {
            if (matchesPrefix(dotClassName, prefix)) {
                return true;
            }
        }
        return false;
    }

    static boolean matchesPrefix(String dotClassName, String normalizedPrefix) {
        if (normalizedPrefix == null || normalizedPrefix.isEmpty()) {
            return false;
        }
        if (dotClassName.equals(normalizedPrefix)) {
            return true;
        }
        if (!dotClassName.startsWith(normalizedPrefix)) {
            return false;
        }
        char boundary = dotClassName.charAt(normalizedPrefix.length());
        return boundary == '.' || boundary == '$';
    }

    private static Set<String> normalizePrefixes(Collection<String> raw, boolean rejectOwnSdk) {
        if (raw == null || raw.isEmpty()) {
            return Collections.emptySet();
        }
        Set<String> normalized = new LinkedHashSet<>();
        for (String entry : raw) {
            if (entry == null) {
                continue;
            }
            String value = entry.trim().replace('/', '.');
            while (value.startsWith(".")) {
                value = value.substring(1);
            }
            while (value.endsWith(".")) {
                value = value.substring(0, value.length() - 1);
            }
            if (value.isEmpty()) {
                continue;
            }
            if (rejectOwnSdk && LionscopePackages.isOwnSdkPackagePrefix(value)) {
                continue;
            }
            normalized.add(value);
        }
        return Collections.unmodifiableSet(normalized);
    }
}
