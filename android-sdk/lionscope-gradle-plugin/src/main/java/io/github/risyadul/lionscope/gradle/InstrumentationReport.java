package io.github.risyadul.lionscope.gradle;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.TreeMap;

/**
 * Immutable build report summarizing Lionscope instrumentation for a debuggable variant:
 * <ul>
 *   <li>Actual injected hook counts (scanned from post-transform bytecode so results remain accurate under
 *       Gradle build-cache hits).</li>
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

    private final String variantName;
    private final String pluginVersion;
    private final int scannedClassCount;
    private final int hookedClassCount;
    private final int resolvedLibraryCount;
    private final Map<String, Integer> hookCounts;
    private final List<MissedCallSite> missedCallSites;
    private final List<UnhookedLibrary> unhookedLibraries;

    /**
     * Creates an immutable instrumentation report.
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
        this.variantName = Objects.requireNonNull(variantName, "variantName");
        this.pluginVersion = Objects.requireNonNull(pluginVersion, "pluginVersion");
        this.scannedClassCount = scannedClassCount;
        this.hookedClassCount = hookedClassCount;
        this.resolvedLibraryCount = resolvedLibraryCount;
        this.hookCounts = Collections.unmodifiableMap(new TreeMap<>(hookCounts));
        this.missedCallSites = Collections.unmodifiableList(missedCallSites.stream().sorted().toList());
        this.unhookedLibraries =
                Collections.unmodifiableList(unhookedLibraries.stream().sorted().toList());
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
