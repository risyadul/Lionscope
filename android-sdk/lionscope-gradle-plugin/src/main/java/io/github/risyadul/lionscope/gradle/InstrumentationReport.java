package io.github.risyadul.lionscope.gradle;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.TreeMap;

/**
 * Immutable build report summarizing Lionscope instrumentation for a debuggable variant:
 * <ul>
 *   <li>Actual injected hook counts (scanned from post-transform bytecode so results remain accurate under
 *       Gradle build-cache hits).</li>
 *   <li>Method-probe summary (configured scope, span thresholds, probed classes and precise/coarse method
 *       counts, and the top probed packages).</li>
 *   <li>Missed call sites where another bytecode plugin (such as Firebase Performance or New Relic) rewrote
 *       a call before Lionscope saw it.</li>
 *   <li>Libraries present on the variant's runtime classpath that Lionscope did not hook (such as OkHttp 3,
 *       Room 3, Navigation 3, Voyager, Ktor CIO, Cronet, or libraries disabled in {@code lionscope {}}).</li>
 * </ul>
 */
public final class InstrumentationReport {

    /** A call site invoking a known third-party APM wrapper instead of the original platform/library API. */
    public static final class MissedCallSite implements Comparable<MissedCallSite> {
        private final String callerClass;
        private final String callerMethod;
        private final String toolName;
        private final String apiCategory;
        private final String wrapperTarget;
        private final int count;

        /**
         * Creates a missed call-site entry.
         *
         * @param callerClass dot-separated calling class name
         * @param callerMethod calling method name
         * @param toolName APM tool name
         * @param apiCategory shadowed API category
         * @param wrapperTarget dot-separated APM wrapper method
         * @param count number of occurrences in the calling method
         */
        public MissedCallSite(
                String callerClass,
                String callerMethod,
                String toolName,
                String apiCategory,
                String wrapperTarget,
                int count) {
            this.callerClass = Objects.requireNonNull(callerClass, "callerClass");
            this.callerMethod = Objects.requireNonNull(callerMethod, "callerMethod");
            this.toolName = Objects.requireNonNull(toolName, "toolName");
            this.apiCategory = Objects.requireNonNull(apiCategory, "apiCategory");
            this.wrapperTarget = Objects.requireNonNull(wrapperTarget, "wrapperTarget");
            this.count = count;
        }

        /** @return dot-separated calling class name */
        public String getCallerClass() {
            return callerClass;
        }

        /** @return calling method name */
        public String getCallerMethod() {
            return callerMethod;
        }

        /** @return third-party APM tool display name */
        public String getToolName() {
            return toolName;
        }

        /** @return shadowed platform/library API category */
        public String getApiCategory() {
            return apiCategory;
        }

        /** @return dot-separated APM wrapper method */
        public String getWrapperTarget() {
            return wrapperTarget;
        }

        /** @return number of occurrences in the calling method */
        public int getCount() {
            return count;
        }

        @Override
        public int compareTo(MissedCallSite other) {
            int c = this.callerClass.compareTo(other.callerClass);
            if (c != 0) {
                return c;
            }
            c = this.callerMethod.compareTo(other.callerMethod);
            if (c != 0) {
                return c;
            }
            return this.wrapperTarget.compareTo(other.wrapperTarget);
        }
    }

    /** A library resolved on the runtime classpath that Lionscope did not hook, with the reason. */
    public static final class UnhookedLibrary implements Comparable<UnhookedLibrary> {
        private final String coordinate;
        private final String version;
        private final String reason;

        /**
         * Creates an unhooked library entry.
         *
         * @param coordinate Maven {@code group:artifact}
         * @param version resolved library version
         * @param reason human-readable explanation why the library was not hooked
         */
        public UnhookedLibrary(String coordinate, String version, String reason) {
            this.coordinate = Objects.requireNonNull(coordinate, "coordinate");
            this.version = version == null ? "" : version;
            this.reason = Objects.requireNonNull(reason, "reason");
        }

        /** @return Maven {@code group:artifact} */
        public String getCoordinate() {
            return coordinate;
        }

        /** @return resolved library version */
        public String getVersion() {
            return version;
        }

        /** @return explanation why this library was not hooked */
        public String getReason() {
            return reason;
        }

        /** @return {@code group:artifact:version} (or {@code group:artifact} if version is empty) */
        public String coordinateWithVersion() {
            return version.isEmpty() ? coordinate : coordinate + ":" + version;
        }

        @Override
        public int compareTo(UnhookedLibrary other) {
            int c = this.coordinate.compareTo(other.coordinate);
            if (c != 0) {
                return c;
            }
            c = this.version.compareTo(other.version);
            if (c != 0) {
                return c;
            }
            return this.reason.compareTo(other.reason);
        }
    }

    /** Build-time probed method counts for one package bucket. */
    public static final class ProbedPackageCount implements Comparable<ProbedPackageCount> {
        private final String packagePrefix;
        private final String library;
        private final int preciseMethods;
        private final int coarseMethods;

        /**
         * Creates a probed-package count entry.
         *
         * @param packagePrefix normalized package prefix (2 or 3 segments)
         * @param library Maven {@code group:artifact} coordinate, or empty string for app/local classes
         * @param preciseMethods methods probed with {@code Probe.i()/o()}
         * @param coarseMethods methods probed with {@code Probe.ci()/co()}
         */
        public ProbedPackageCount(String packagePrefix, String library, int preciseMethods, int coarseMethods) {
            this.packagePrefix = Objects.requireNonNull(packagePrefix, "packagePrefix");
            this.library = library == null ? "" : library;
            this.preciseMethods = preciseMethods;
            this.coarseMethods = coarseMethods;
        }

        /** @return normalized package prefix */
        public String getPackagePrefix() {
            return packagePrefix;
        }

        /** @return Maven {@code group:artifact} coordinate, or empty string for app/local code */
        public String getLibrary() {
            return library;
        }

        /** @return methods probed on the precise {@code nanoTime()} clock */
        public int getPreciseMethods() {
            return preciseMethods;
        }

        /** @return methods probed on the coarse clock */
        public int getCoarseMethods() {
            return coarseMethods;
        }

        /** @return total probed methods in this package */
        public int getTotalMethods() {
            return preciseMethods + coarseMethods;
        }

        @Override
        public int compareTo(ProbedPackageCount other) {
            int c = Integer.compare(other.getTotalMethods(), this.getTotalMethods());
            if (c != 0) {
                return c;
            }
            c = Integer.compare(other.preciseMethods, this.preciseMethods);
            if (c != 0) {
                return c;
            }
            return this.packagePrefix.compareTo(other.packagePrefix);
        }
    }

    /** Build-time method-probe configuration and post-transform probe counts. */
    public static final class MethodProbeSummary {
        private final boolean enabled;
        private final MethodScope scope;
        private final long appThresholdMs;
        private final long deepThresholdMs;
        private final long semanticThresholdMs;
        private final int probedClassCount;
        private final int preciseMethodCount;
        private final int coarseMethodCount;
        private final List<ProbedPackageCount> topPackages;

        /**
         * Creates an immutable build-time method-probe summary with probes enabled.
         *
         * @param scope active method scope
         * @param appThresholdMs configured app/boundary span threshold in milliseconds
         * @param deepThresholdMs configured deep/library span threshold in milliseconds
         * @param semanticThresholdMs configured semantic span threshold in milliseconds
         * @param probedClassCount non-Lionscope classes containing at least one probed method
         * @param preciseMethodCount methods carrying {@code Probe.o(long, int)}
         * @param coarseMethodCount methods carrying {@code Probe.co(long, int)}
         * @param topPackages bounded top packages ranked by probed method count
         */
        public MethodProbeSummary(
                MethodScope scope,
                long appThresholdMs,
                long deepThresholdMs,
                long semanticThresholdMs,
                int probedClassCount,
                int preciseMethodCount,
                int coarseMethodCount,
                List<ProbedPackageCount> topPackages) {
            this(
                    true,
                    scope,
                    appThresholdMs,
                    deepThresholdMs,
                    semanticThresholdMs,
                    probedClassCount,
                    preciseMethodCount,
                    coarseMethodCount,
                    topPackages);
        }

        /**
         * Creates an immutable build-time method-probe summary.
         *
         * @param enabled whether the method-probe pass was enabled for this variant
         * @param scope configured method scope (reported as {@code "off"} when {@code enabled} is {@code false})
         * @param appThresholdMs configured app/boundary span threshold in milliseconds
         * @param deepThresholdMs configured deep/library span threshold in milliseconds
         * @param semanticThresholdMs configured semantic span threshold in milliseconds
         * @param probedClassCount non-Lionscope classes containing at least one probed method
         * @param preciseMethodCount methods carrying {@code Probe.o(long, int)}
         * @param coarseMethodCount methods carrying {@code Probe.co(long, int)}
         * @param topPackages bounded top packages ranked by probed method count
         */
        public MethodProbeSummary(
                boolean enabled,
                MethodScope scope,
                long appThresholdMs,
                long deepThresholdMs,
                long semanticThresholdMs,
                int probedClassCount,
                int preciseMethodCount,
                int coarseMethodCount,
                List<ProbedPackageCount> topPackages) {
            this.enabled = enabled;
            this.scope = scope == null ? MethodScope.EXTENDED : scope;
            this.appThresholdMs = Math.max(0L, appThresholdMs);
            this.deepThresholdMs = Math.max(0L, deepThresholdMs);
            this.semanticThresholdMs = Math.max(0L, semanticThresholdMs);
            this.probedClassCount = probedClassCount;
            this.preciseMethodCount = preciseMethodCount;
            this.coarseMethodCount = coarseMethodCount;
            this.topPackages = topPackages == null
                    ? Collections.emptyList()
                    : Collections.unmodifiableList(topPackages.stream().sorted().toList());
        }

        /** @return empty summary with ADR 0005 default scope and thresholds */
        public static MethodProbeSummary empty() {
            return new MethodProbeSummary(
                    true,
                    MethodScope.EXTENDED,
                    MethodsOptions.DEFAULT_APP_THRESHOLD_MS,
                    MethodsOptions.DEFAULT_DEEP_THRESHOLD_MS,
                    MethodsOptions.DEFAULT_SEMANTIC_THRESHOLD_MS,
                    0,
                    0,
                    0,
                    Collections.emptyList());
        }

        /** @return {@code true} when the method-probe pass was enabled for this variant */
        public boolean isEnabled() {
            return enabled;
        }

        /** @return configured method scope */
        public MethodScope getScope() {
            return scope;
        }

        /** @return lowercase scope name ({@code extended}, {@code boundary}, {@code all}, or {@code off}) */
        public String scopeName() {
            return enabled ? scope.name().toLowerCase(Locale.ROOT) : "off";
        }

        /** @return app/boundary span threshold in milliseconds */
        public long getAppThresholdMs() {
            return appThresholdMs;
        }

        /** @return deep/library span threshold in milliseconds */
        public long getDeepThresholdMs() {
            return deepThresholdMs;
        }

        /** @return semantic span threshold in milliseconds */
        public long getSemanticThresholdMs() {
            return semanticThresholdMs;
        }

        /** @return non-Lionscope classes with at least one probed method */
        public int getProbedClassCount() {
            return probedClassCount;
        }

        /** @return methods probed on the precise {@code nanoTime()} clock */
        public int getPreciseMethodCount() {
            return preciseMethodCount;
        }

        /** @return methods probed on the coarse clock */
        public int getCoarseMethodCount() {
            return coarseMethodCount;
        }

        /** @return total probed methods (precise + coarse) */
        public int getTotalProbedMethodCount() {
            return preciseMethodCount + coarseMethodCount;
        }

        /** @return bounded top probed packages ordered by descending method count */
        public List<ProbedPackageCount> getTopPackages() {
            return topPackages;
        }
    }

    private final String variantName;
    private final String pluginVersion;
    private final int scannedClassCount;
    private final int hookedClassCount;
    private final int resolvedLibraryCount;
    private final Map<String, Integer> hookCounts;
    private final List<MissedCallSite> missedCallSites;
    private final List<UnhookedLibrary> unhookedLibraries;
    private final MethodProbeSummary methodProbes;

    /**
     * Creates an immutable instrumentation report with an empty method-probe summary.
     *
     * @param variantName Android variant name
     * @param pluginVersion Lionscope plugin version
     * @param scannedClassCount non-Lionscope classes scanned
     * @param hookedClassCount non-Lionscope classes containing at least one hook call
     * @param resolvedLibraryCount resolved external libraries on runtime classpath
     * @param hookCounts hook target to call-site count map
     * @param missedCallSites calls into known third-party APM wrappers
     * @param unhookedLibraries resolved libraries not hooked by Lionscope
     */
    public InstrumentationReport(
            String variantName,
            String pluginVersion,
            int scannedClassCount,
            int hookedClassCount,
            int resolvedLibraryCount,
            Map<String, Integer> hookCounts,
            List<MissedCallSite> missedCallSites,
            List<UnhookedLibrary> unhookedLibraries) {
        this(
                variantName,
                pluginVersion,
                scannedClassCount,
                hookedClassCount,
                resolvedLibraryCount,
                hookCounts,
                missedCallSites,
                unhookedLibraries,
                MethodProbeSummary.empty());
    }

    /**
     * Creates an immutable instrumentation report including build-time method-probe counts.
     *
     * @param variantName Android variant name
     * @param pluginVersion Lionscope plugin version
     * @param scannedClassCount non-Lionscope classes scanned
     * @param hookedClassCount non-Lionscope classes containing at least one hook call
     * @param resolvedLibraryCount resolved external libraries on runtime classpath
     * @param hookCounts hook target to call-site count map
     * @param missedCallSites calls into known third-party APM wrappers
     * @param unhookedLibraries resolved libraries not hooked by Lionscope
     * @param methodProbes build-time method-probe summary
     */
    public InstrumentationReport(
            String variantName,
            String pluginVersion,
            int scannedClassCount,
            int hookedClassCount,
            int resolvedLibraryCount,
            Map<String, Integer> hookCounts,
            List<MissedCallSite> missedCallSites,
            List<UnhookedLibrary> unhookedLibraries,
            MethodProbeSummary methodProbes) {
        this.variantName = Objects.requireNonNull(variantName, "variantName");
        this.pluginVersion = Objects.requireNonNull(pluginVersion, "pluginVersion");
        this.scannedClassCount = scannedClassCount;
        this.hookedClassCount = hookedClassCount;
        this.resolvedLibraryCount = resolvedLibraryCount;
        this.hookCounts = Collections.unmodifiableMap(new TreeMap<>(hookCounts));
        this.missedCallSites = Collections.unmodifiableList(missedCallSites.stream().sorted().toList());
        this.unhookedLibraries =
                Collections.unmodifiableList(unhookedLibraries.stream().sorted().toList());
        this.methodProbes = methodProbes == null ? MethodProbeSummary.empty() : methodProbes;
    }

    /** @return Android variant name */
    public String getVariantName() {
        return variantName;
    }

    /** @return Lionscope plugin version */
    public String getPluginVersion() {
        return pluginVersion;
    }

    /** @return total non-Lionscope classes scanned */
    public int getScannedClassCount() {
        return scannedClassCount;
    }

    /** @return non-Lionscope classes with at least one injected hook call */
    public int getHookedClassCount() {
        return hookedClassCount;
    }

    /** @return total resolved external libraries */
    public int getResolvedLibraryCount() {
        return resolvedLibraryCount;
    }

    /** @return sorted map of hook target to call-site count */
    public Map<String, Integer> getHookCounts() {
        return hookCounts;
    }

    /** @return sum of all injected hook call sites */
    public int getTotalHookSites() {
        int total = 0;
        for (int count : hookCounts.values()) {
            total += count;
        }
        return total;
    }

    /** @return sorted list of missed call sites */
    public List<MissedCallSite> getMissedCallSites() {
        return missedCallSites;
    }

    /** @return sum of all missed call site occurrences */
    public int getTotalMissedCallSites() {
        int total = 0;
        for (MissedCallSite site : missedCallSites) {
            total += site.getCount();
        }
        return total;
    }

    /** @return sorted list of libraries found on the classpath but not hooked */
    public List<UnhookedLibrary> getUnhookedLibraries() {
        return unhookedLibraries;
    }

    /** @return build-time method-probe summary */
    public MethodProbeSummary getMethodProbes() {
        return methodProbes;
    }

    /**
     * Formats a concise human-readable text report.
     *
     * @return report text
     */
    public String toText() {
        StringBuilder sb = new StringBuilder();
        sb.append("Lionscope Instrumentation Report\n");
        sb.append("variant=").append(variantName).append('\n');
        sb.append("pluginVersion=").append(pluginVersion).append('\n');
        sb.append("scannedClasses=").append(scannedClassCount).append('\n');
        sb.append("hookedClasses=").append(hookedClassCount).append('\n');
        sb.append("totalHookSites=").append(getTotalHookSites()).append('\n');
        sb.append("resolvedLibraries=").append(resolvedLibraryCount).append('\n');
        sb.append("methodScope=").append(methodProbes.scopeName()).append('\n');
        sb.append("probedClasses=").append(methodProbes.getProbedClassCount()).append('\n');
        sb.append("probedMethods=")
                .append(methodProbes.getTotalProbedMethodCount())
                .append(" (precise=")
                .append(methodProbes.getPreciseMethodCount())
                .append(", coarse=")
                .append(methodProbes.getCoarseMethodCount())
                .append(")\n");
        sb.append('\n');

        sb.append("[Hook counts]\n");
        if (hookCounts.isEmpty()) {
            sb.append("(none)\n");
        } else {
            for (Map.Entry<String, Integer> entry : hookCounts.entrySet()) {
                sb.append("  ").append(entry.getKey()).append(": ").append(entry.getValue()).append('\n');
            }
        }
        sb.append('\n');

        sb.append("[Method probes]\n");
        sb.append("  scope: ").append(methodProbes.scopeName()).append('\n');
        sb.append("  thresholdsMs: app=")
                .append(methodProbes.getAppThresholdMs())
                .append(", deep=")
                .append(methodProbes.getDeepThresholdMs())
                .append(", semantic=")
                .append(methodProbes.getSemanticThresholdMs())
                .append('\n');
        sb.append("  probedClasses: ").append(methodProbes.getProbedClassCount()).append('\n');
        sb.append("  preciseMethods: ").append(methodProbes.getPreciseMethodCount()).append('\n');
        sb.append("  coarseMethods: ").append(methodProbes.getCoarseMethodCount()).append('\n');
        if (methodProbes.getTopPackages().isEmpty()) {
            sb.append("  topPackages: (none)\n");
        } else {
            sb.append("  topPackages:\n");
            for (ProbedPackageCount pkg : methodProbes.getTopPackages()) {
                sb.append("    ")
                        .append(pkg.getPackagePrefix())
                        .append(": ")
                        .append(pkg.getTotalMethods())
                        .append(" (precise=")
                        .append(pkg.getPreciseMethods())
                        .append(", coarse=")
                        .append(pkg.getCoarseMethods())
                        .append(')');
                if (!pkg.getLibrary().isEmpty()) {
                    sb.append(" [").append(pkg.getLibrary()).append(']');
                }
                sb.append('\n');
            }
        }
        sb.append('\n');

        sb.append("[Missed call sites]\n");
        if (missedCallSites.isEmpty()) {
            sb.append("(none)\n");
        } else {
            for (MissedCallSite site : missedCallSites) {
                sb.append("  ")
                        .append(site.getCallerClass())
                        .append('.')
                        .append(site.getCallerMethod())
                        .append(" -> ")
                        .append(site.getWrapperTarget())
                        .append(" [")
                        .append(site.getToolName())
                        .append(", ")
                        .append(site.getApiCategory())
                        .append("] (x")
                        .append(site.getCount())
                        .append(")\n");
            }
        }
        sb.append('\n');

        sb.append("[Libraries found but not hooked]\n");
        if (unhookedLibraries.isEmpty()) {
            sb.append("(none)\n");
        } else {
            for (UnhookedLibrary lib : unhookedLibraries) {
                sb.append("  ")
                        .append(lib.coordinateWithVersion())
                        .append(": ")
                        .append(lib.getReason())
                        .append('\n');
            }
        }
        return sb.toString();
    }

    /**
     * Formats a deterministic JSON representation of this report.
     *
     * @return JSON string
     */
    public String toJson() {
        StringBuilder sb = new StringBuilder();
        sb.append("{\n");
        sb.append("  \"schemaVersion\": 1,\n");
        sb.append("  \"variant\": \"").append(LibraryTable.escapeJson(variantName)).append("\",\n");
        sb.append("  \"pluginVersion\": \"").append(LibraryTable.escapeJson(pluginVersion)).append("\",\n");
        sb.append("  \"scannedClasses\": ").append(scannedClassCount).append(",\n");
        sb.append("  \"hookedClasses\": ").append(hookedClassCount).append(",\n");
        sb.append("  \"totalHookSites\": ").append(getTotalHookSites()).append(",\n");
        sb.append("  \"resolvedLibraries\": ").append(resolvedLibraryCount).append(",\n");

        sb.append("  \"methodProbes\": {\n");
        sb.append("    \"enabled\": ").append(methodProbes.isEnabled()).append(",\n");
        sb.append("    \"scope\": \"").append(LibraryTable.escapeJson(methodProbes.scopeName())).append("\",\n");
        sb.append("    \"appThresholdMs\": ").append(methodProbes.getAppThresholdMs()).append(",\n");
        sb.append("    \"deepThresholdMs\": ").append(methodProbes.getDeepThresholdMs()).append(",\n");
        sb.append("    \"semanticThresholdMs\": ").append(methodProbes.getSemanticThresholdMs()).append(",\n");
        sb.append("    \"probedClasses\": ").append(methodProbes.getProbedClassCount()).append(",\n");
        sb.append("    \"preciseMethods\": ").append(methodProbes.getPreciseMethodCount()).append(",\n");
        sb.append("    \"coarseMethods\": ").append(methodProbes.getCoarseMethodCount()).append(",\n");
        sb.append("    \"totalProbedMethods\": ").append(methodProbes.getTotalProbedMethodCount()).append(",\n");
        sb.append("    \"topPackages\": [");
        List<ProbedPackageCount> topPkgs = methodProbes.getTopPackages();
        if (!topPkgs.isEmpty()) {
            sb.append('\n');
            for (int i = 0; i < topPkgs.size(); i++) {
                ProbedPackageCount pkg = topPkgs.get(i);
                sb.append("      {\"package\": \"")
                        .append(LibraryTable.escapeJson(pkg.getPackagePrefix()))
                        .append("\", \"library\": \"")
                        .append(LibraryTable.escapeJson(pkg.getLibrary()))
                        .append("\", \"preciseMethods\": ")
                        .append(pkg.getPreciseMethods())
                        .append(", \"coarseMethods\": ")
                        .append(pkg.getCoarseMethods())
                        .append(", \"totalMethods\": ")
                        .append(pkg.getTotalMethods())
                        .append('}');
                if (i + 1 < topPkgs.size()) {
                    sb.append(',');
                }
                sb.append('\n');
            }
            sb.append("    ");
        }
        sb.append("]\n");
        sb.append("  },\n");

        sb.append("  \"hookCounts\": {");
        if (!hookCounts.isEmpty()) {
            sb.append('\n');
            int i = 0;
            for (Map.Entry<String, Integer> entry : hookCounts.entrySet()) {
                sb.append("    \"")
                        .append(LibraryTable.escapeJson(entry.getKey()))
                        .append("\": ")
                        .append(entry.getValue());
                if (++i < hookCounts.size()) {
                    sb.append(',');
                }
                sb.append('\n');
            }
            sb.append("  ");
        }
        sb.append("},\n");

        sb.append("  \"missedCallSites\": [");
        if (!missedCallSites.isEmpty()) {
            sb.append('\n');
            for (int i = 0; i < missedCallSites.size(); i++) {
                MissedCallSite site = missedCallSites.get(i);
                sb.append("    {\"callerClass\": \"")
                        .append(LibraryTable.escapeJson(site.getCallerClass()))
                        .append("\", \"callerMethod\": \"")
                        .append(LibraryTable.escapeJson(site.getCallerMethod()))
                        .append("\", \"tool\": \"")
                        .append(LibraryTable.escapeJson(site.getToolName()))
                        .append("\", \"api\": \"")
                        .append(LibraryTable.escapeJson(site.getApiCategory()))
                        .append("\", \"target\": \"")
                        .append(LibraryTable.escapeJson(site.getWrapperTarget()))
                        .append("\", \"count\": ")
                        .append(site.getCount())
                        .append('}');
                if (i + 1 < missedCallSites.size()) {
                    sb.append(',');
                }
                sb.append('\n');
            }
            sb.append("  ");
        }
        sb.append("],\n");

        sb.append("  \"unhookedLibraries\": [");
        if (!unhookedLibraries.isEmpty()) {
            sb.append('\n');
            for (int i = 0; i < unhookedLibraries.size(); i++) {
                UnhookedLibrary lib = unhookedLibraries.get(i);
                sb.append("    {\"coordinate\": \"")
                        .append(LibraryTable.escapeJson(lib.getCoordinate()))
                        .append("\", \"version\": \"")
                        .append(LibraryTable.escapeJson(lib.getVersion()))
                        .append("\", \"reason\": \"")
                        .append(LibraryTable.escapeJson(lib.getReason()))
                        .append("\"}");
                if (i + 1 < unhookedLibraries.size()) {
                    sb.append(',');
                }
                sb.append('\n');
            }
            sb.append("  ");
        }
        sb.append("]\n");
        sb.append("}\n");
        return sb.toString();
    }

    /**
     * Writes both the text and JSON reports to the given paths.
     *
     * @param textPath text report path
     * @param jsonPath JSON report path
     * @throws IOException if writing fails
     */
    public void writeTo(Path textPath, Path jsonPath) throws IOException {
        if (textPath.getParent() != null) {
            Files.createDirectories(textPath.getParent());
        }
        if (jsonPath.getParent() != null) {
            Files.createDirectories(jsonPath.getParent());
        }
        Files.writeString(textPath, toText(), StandardCharsets.UTF_8);
        Files.writeString(jsonPath, toJson(), StandardCharsets.UTF_8);
    }
}
