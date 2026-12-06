package io.github.risyadul.lionscope.gradle.probes;

import io.github.risyadul.lionscope.gradle.LibraryTable;
import io.github.risyadul.lionscope.gradle.LionscopePackages;
import io.github.risyadul.lionscope.gradle.MethodScope;
import io.github.risyadul.lionscope.gradle.MethodsOptions;
import java.util.Collection;
import java.util.Collections;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Objects;
import java.util.Set;

/**
 * Immutable method-probe configuration and package classification policy (ADR 0005).
 *
 * <p>All three scopes ({@link MethodScope#EXTENDED} default, {@link MethodScope#BOUNDARY}, and
 * {@link MethodScope#ALL}) are active by default in selected debuggable variants.
 *
 * <p>Precedence for a class:
 * <ol>
 *   <li>Lionscope's own SDK packages ({@link LionscopePackages#isOwnSdkClass(String)}) are NEVER probed.</li>
 *   <li>{@code exclude} prefixes always skip the class.</li>
 *   <li>{@code deep} prefixes opt skipped packages into full coarse-clock ({@link ProbeClock#COARSE}) probing
 *       (never Lionscope's own packages).</li>
 *   <li>The scope skip list always wins (boundary methods included):
 *       <ul>
 *         <li>Every scope skips {@link #BASE_SKIP_PREFIXES} ({@code java.}, {@code javax.}, {@code sun.},
 *             {@code kotlin.}, {@code kotlinx.coroutines.}, {@code androidx.compose.runtime.},
 *             {@code androidx.collection.}).</li>
 *         <li>{@link MethodScope#EXTENDED} additionally skips {@link #EXTENDED_SKIP_PREFIXES} ({@code androidx.},
 *             {@code com.google.android.material.}, {@code com.google.protobuf.}, {@code okio.}).</li>
 *       </ul>
 *   </li>
 *   <li>{@code include} prefixes probe matching non-skipped classes on {@link ProbeClock#PRECISE}.</li>
 *   <li>App and local-module classes (absent from {@link LibraryTable}) probe every eligible method on
 *       {@link ProbeClock#PRECISE}.</li>
 *   <li>External library classes:
 *       <ul>
 *         <li>{@link MethodScope#BOUNDARY}: boundary methods only (from {@link BoundaryIndex}), on
 *             {@link ProbeClock#PRECISE} (2 ms default threshold).</li>
 *         <li>{@link MethodScope#EXTENDED} and {@link MethodScope#ALL}: boundary methods on
 *             {@link ProbeClock#PRECISE} (2 ms default threshold) and all other eligible methods on
 *             {@link ProbeClock#COARSE} (16 ms default threshold).</li>
 *       </ul>
 *   </li>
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

    /** Additional packages skipped under the default {@link MethodScope#EXTENDED} scope (ADR 0005 Decision 4). */
    public static final List<String> EXTENDED_SKIP_PREFIXES = List.of(
            "androidx",
            "com.google.android.material",
            "com.google.protobuf",
            "okio");

    /** Per-class probe plan combining the class's default clock and whether boundary overrides use {@link ProbeClock#PRECISE}. */
    public static final class ClassProbePlan {
        /** Class is completely skipped (never probed, boundary methods included). */
        public static final ClassProbePlan SKIP = new ClassProbePlan(ProbeClock.NONE, false);
        /** Every eligible method in the class uses {@link ProbeClock#PRECISE}. */
        public static final ClassProbePlan ALL_PRECISE = new ClassProbePlan(ProbeClock.PRECISE, false);
        /** Every eligible method in the class uses {@link ProbeClock#COARSE}. */
        public static final ClassProbePlan ALL_COARSE = new ClassProbePlan(ProbeClock.COARSE, false);
        /** Non-boundary methods use {@link ProbeClock#COARSE}; boundary overrides use {@link ProbeClock#PRECISE}. */
        public static final ClassProbePlan COARSE_WITH_PRECISE_BOUNDARIES = new ClassProbePlan(ProbeClock.COARSE, true);
        /** Only boundary overrides are probed, using {@link ProbeClock#PRECISE}. */
        public static final ClassProbePlan BOUNDARY_ONLY_PRECISE = new ClassProbePlan(ProbeClock.NONE, true);

        private final ProbeClock defaultClock;
        private final boolean boundaryPrecise;

        private ClassProbePlan(ProbeClock defaultClock, boolean boundaryPrecise) {
            this.defaultClock = defaultClock;
            this.boundaryPrecise = boundaryPrecise;
        }

        /** @return clock used for non-boundary methods ({@link ProbeClock#NONE} when only boundary methods are probed) */
        public ProbeClock getDefaultClock() {
            return defaultClock;
        }

        /** @return {@code true} when matching boundary methods should be probed on {@link ProbeClock#PRECISE} */
        public boolean isBoundaryPrecise() {
            return boundaryPrecise;
        }

        /** @return {@code true} when no method in this class can ever be probed */
        public boolean isSkipped() {
            return defaultClock == ProbeClock.NONE && !boundaryPrecise;
        }

        @Override
        public boolean equals(Object o) {
            if (this == o) {
                return true;
            }
            if (!(o instanceof ClassProbePlan that)) {
                return false;
            }
            return boundaryPrecise == that.boundaryPrecise && defaultClock == that.defaultClock;
        }

        @Override
        public int hashCode() {
            return Objects.hash(defaultClock, boundaryPrecise);
        }

        @Override
        public String toString() {
            return "ClassProbePlan{defaultClock=" + defaultClock + ", boundaryPrecise=" + boundaryPrecise + '}';
        }
    }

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
     * Creates a default {@link MethodScope#EXTENDED} probe configuration with ADR 0005 defaults.
     *
     * @param libraryTable resolved external library table (or {@code null} for empty)
     * @return probe configuration for {@code extended} scope
     */
    public static ProbeConfig extendedDefaults(LibraryTable libraryTable) {
        return new ProbeConfig(
                MethodScope.EXTENDED,
                Collections.emptySet(),
                Collections.emptySet(),
                Collections.emptySet(),
                MethodsOptions.DEFAULT_TRIVIAL_MAX_INSTRUCTIONS,
                DEFAULT_MAX_INSTRUCTIONS,
                true,
                libraryTable);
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
     * Resolves the {@link ClassProbePlan} for a class (dot-separated fully qualified class name).
     *
     * @param dotClassName dot-separated class name (e.g. {@code com.example.app.HomeActivity})
     * @return per-class probe plan
     */
    public ClassProbePlan resolveClassPlan(String dotClassName) {
        if (dotClassName == null || dotClassName.isEmpty() || LionscopePackages.isOwnSdkClass(dotClassName)) {
            return ClassProbePlan.SKIP;
        }
        if (matchesAnyPrefix(dotClassName, exclude)) {
            return ClassProbePlan.SKIP;
        }
        if (matchesAnyPrefix(dotClassName, deep)) {
            return ClassProbePlan.ALL_COARSE;
        }
        if (matchesAnyPrefix(dotClassName, BASE_SKIP_PREFIXES)) {
            return ClassProbePlan.SKIP;
        }
        if (scope == MethodScope.EXTENDED && matchesAnyPrefix(dotClassName, EXTENDED_SKIP_PREFIXES)) {
            return ClassProbePlan.SKIP;
        }
        if (matchesAnyPrefix(dotClassName, include)) {
            return ClassProbePlan.ALL_PRECISE;
        }
        if (libraryTable.lookupClass(dotClassName) == null) {
            return ClassProbePlan.ALL_PRECISE;
        }
        if (scope == MethodScope.BOUNDARY) {
            return ClassProbePlan.BOUNDARY_ONLY_PRECISE;
        }
        return ClassProbePlan.COARSE_WITH_PRECISE_BOUNDARIES;
    }

    /**
     * Determines the default {@link ProbeClock} for non-boundary methods of a class (dot-separated fully
     * qualified class name).
     *
     * @param dotClassName dot-separated class name (e.g. {@code com.example.app.HomeActivity})
     * @return {@link ProbeClock#NONE}, {@link ProbeClock#PRECISE}, or {@link ProbeClock#COARSE}
     */
    public ProbeClock resolveClock(String dotClassName) {
        return resolveClassPlan(dotClassName).getDefaultClock();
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
