package io.github.risyadul.lionscope.gradle.hooks;

import io.github.risyadul.lionscope.gradle.LibraryInfo;
import io.github.risyadul.lionscope.gradle.LibraryTable;
import java.util.Collections;
import java.util.LinkedHashSet;
import java.util.Objects;
import java.util.Set;

/**
 * Immutable snapshot of hook configuration and resolved {@link LibraryTable} passed to {@link ClassHook}
 * implementations during the shared hook pass.
 */
public final class HookConfig {

    private final boolean networkOkhttp;
    private final boolean networkHttpUrlConnection;
    private final boolean urlOpenConnection;
    private final boolean urlOpenConnectionProxy;
    private final boolean urlOpenStream;
    private final Set<String> networkExcludePackages;
    private final Set<String> networkExcludeHosts;
    private final boolean storageAutoRegister;
    private final boolean navigationAutoTrack;
    private final boolean semanticSqlite;
    private final boolean semanticInflate;
    private final boolean semanticImages;
    private final LibraryTable libraryTable;

    /**
     * Creates an immutable hook configuration snapshot.
     *
     * @param networkOkhttp whether OkHttp capture is enabled
     * @param networkHttpUrlConnection master switch for HttpURLConnection capture
     * @param urlOpenConnection switch for {@code URL.openConnection()}
     * @param urlOpenConnectionProxy switch for {@code URL.openConnection(Proxy)}
     * @param urlOpenStream switch for {@code URL.openStream()}
     * @param networkExcludePackages package prefixes excluded from automatic network capture
     * @param networkExcludeHosts host names excluded from body capture
     * @param storageAutoRegister whether automatic Room registration is enabled
     * @param navigationAutoTrack whether automatic Navigation tracking is enabled
     * @param semanticSqlite whether SupportSQLite semantic hooks are enabled
     * @param semanticInflate whether layout inflation semantic hooks are enabled
     * @param semanticImages whether image loading semantic hooks are enabled
     * @param libraryTable resolved runtime classpath library table
     */
    public HookConfig(
            boolean networkOkhttp,
            boolean networkHttpUrlConnection,
            boolean urlOpenConnection,
            boolean urlOpenConnectionProxy,
            boolean urlOpenStream,
            Set<String> networkExcludePackages,
            Set<String> networkExcludeHosts,
            boolean storageAutoRegister,
            boolean navigationAutoTrack,
            boolean semanticSqlite,
            boolean semanticInflate,
            boolean semanticImages,
            LibraryTable libraryTable) {
        this.networkOkhttp = networkOkhttp;
        this.networkHttpUrlConnection = networkHttpUrlConnection;
        this.urlOpenConnection = urlOpenConnection;
        this.urlOpenConnectionProxy = urlOpenConnectionProxy;
        this.urlOpenStream = urlOpenStream;
        this.networkExcludePackages = normalizePrefixes(networkExcludePackages);
        this.networkExcludeHosts = Collections.unmodifiableSet(
                new LinkedHashSet<>(networkExcludeHosts == null ? Collections.emptySet() : networkExcludeHosts));
        this.storageAutoRegister = storageAutoRegister;
        this.navigationAutoTrack = navigationAutoTrack;
        this.semanticSqlite = semanticSqlite;
        this.semanticInflate = semanticInflate;
        this.semanticImages = semanticImages;
        this.libraryTable = Objects.requireNonNull(libraryTable, "libraryTable");
    }

    /**
     * Creates a {@link HookConfig} with all default toggles enabled and the given library table.
     *
     * @param libraryTable resolved library table
     * @return default hook config
     */
    public static HookConfig defaults(LibraryTable libraryTable) {
        return new HookConfig(
                true,
                true,
                true,
                true,
                true,
                Collections.emptySet(),
                Collections.emptySet(),
                true,
                true,
                true,
                true,
                true,
                libraryTable == null ? LibraryTable.empty() : libraryTable);
    }

    /** @return whether OkHttp capture is enabled */
    public boolean isNetworkOkhttp() {
        return networkOkhttp;
    }

    /** @return whether HttpURLConnection capture is enabled */
    public boolean isNetworkHttpUrlConnection() {
        return networkHttpUrlConnection;
    }

    /** @return whether {@code URL.openConnection()} rewriting is enabled */
    public boolean isUrlOpenConnection() {
        return networkHttpUrlConnection && urlOpenConnection;
    }

    /** @return whether {@code URL.openConnection(Proxy)} rewriting is enabled */
    public boolean isUrlOpenConnectionProxy() {
        return networkHttpUrlConnection && urlOpenConnectionProxy;
    }

    /** @return whether {@code URL.openStream()} rewriting is enabled */
    public boolean isUrlOpenStream() {
        return networkHttpUrlConnection && urlOpenStream;
    }

    /** @return excluded package prefixes */
    public Set<String> getNetworkExcludePackages() {
        return networkExcludePackages;
    }

    /** @return excluded host names */
    public Set<String> getNetworkExcludeHosts() {
        return networkExcludeHosts;
    }

    /** @return whether automatic Room registration is enabled */
    public boolean isStorageAutoRegister() {
        return storageAutoRegister;
    }

    /** @return whether automatic Navigation tracking is enabled */
    public boolean isNavigationAutoTrack() {
        return navigationAutoTrack;
    }

    /** @return whether SupportSQLite semantic hooks are enabled */
    public boolean isSemanticSqlite() {
        return semanticSqlite;
    }

    /** @return whether layout inflation semantic hooks are enabled */
    public boolean isSemanticInflate() {
        return semanticInflate;
    }

    /** @return whether image loading semantic hooks are enabled */
    public boolean isSemanticImages() {
        return semanticImages;
    }

    /** @return resolved library table */
    public LibraryTable getLibraryTable() {
        return libraryTable;
    }

    /**
     * Returns {@code true} if the dot-separated class name matches any prefix in
     * {@link #getNetworkExcludePackages()}.
     *
     * @param dotClassName fully qualified dot-separated class name
     * @return {@code true} if excluded
     */
    public boolean isPackageExcludedFromNetwork(String dotClassName) {
        if (dotClassName == null || networkExcludePackages.isEmpty()) {
            return false;
        }
        for (String prefix : networkExcludePackages) {
            if (dotClassName.equals(prefix) || dotClassName.startsWith(prefix + ".")) {
                return true;
            }
        }
        return false;
    }

    /**
     * Looks up a resolved library by {@code group:artifact} coordinate.
     *
     * @param coordinate Maven {@code group:artifact}
     * @return resolved library info, or {@code null} if not on the runtime classpath
     */
    public LibraryInfo findLibrary(String coordinate) {
        return libraryTable.findLibrary(coordinate);
    }

    /**
     * Looks up a resolved library by Maven group and base artifact ID, handling KMP {@code -android} and
     * {@code -jvm} variant suffixes.
     *
     * @param group Maven group ID
     * @param baseArtifact base artifact ID
     * @return resolved library info, or {@code null} if not on the runtime classpath
     */
    public LibraryInfo findLibraryByBaseArtifact(String group, String baseArtifact) {
        return libraryTable.findLibraryByBaseArtifact(group, baseArtifact);
    }

    private static Set<String> normalizePrefixes(Set<String> raw) {
        if (raw == null || raw.isEmpty()) {
            return Collections.emptySet();
        }
        Set<String> normalized = new LinkedHashSet<>();
        for (String entry : raw) {
            if (entry == null) {
                continue;
            }
            String trimmed = entry.trim();
            while (trimmed.endsWith(".")) {
                trimmed = trimmed.substring(0, trimmed.length() - 1);
            }
            if (!trimmed.isEmpty()) {
                normalized.add(trimmed);
            }
        }
        return Collections.unmodifiableSet(normalized);
    }
}
