package io.github.risyadul.lionscope.gradle;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Collections;
import java.util.Locale;
import java.util.Set;
import java.util.TreeSet;
import org.gradle.api.DefaultTask;
import org.gradle.api.file.DirectoryProperty;
import org.gradle.api.file.RegularFileProperty;
import org.gradle.api.provider.Property;
import org.gradle.api.provider.SetProperty;
import org.gradle.api.tasks.CacheableTask;
import org.gradle.api.tasks.Input;
import org.gradle.api.tasks.InputFile;
import org.gradle.api.tasks.OutputDirectory;
import org.gradle.api.tasks.PathSensitive;
import org.gradle.api.tasks.PathSensitivity;
import org.gradle.api.tasks.TaskAction;

/**
 * Cacheable task ({@code lionscopeBuildInfo<Variant>}) that generates
 * {@code io.github.risyadul.lionscope.internal.LionscopeBuildInfo} holding the main process name read from
 * the variant's merged {@code AndroidManifest.xml}.
 *
 * <p>The SDK recorder reads {@code LionscopeBuildInfo.MAIN_PROCESS_NAME} once by class name at startup so it
 * can check process eligibility on API 28+ without touching a {@code Context} or performing I/O.
 */
@CacheableTask
public abstract class LionscopeBuildInfoTask extends DefaultTask {

    /** Generated runtime class simple name. */
    public static final String GENERATED_CLASS_SIMPLE_NAME = "LionscopeBuildInfo";

    /** Generated runtime class fully qualified name. */
    public static final String GENERATED_CLASS_NAME =
            LionscopePackages.INTERNAL_PACKAGE + "." + GENERATED_CLASS_SIMPLE_NAME;

    /**
     * Merged {@code AndroidManifest.xml} for this variant.
     *
     * @return merged manifest file
     */
    @InputFile
    @PathSensitive(PathSensitivity.RELATIVE)
    public abstract RegularFileProperty getMergedManifest();

    /**
     * Variant application ID (fallback if the merged manifest omits {@code package}).
     *
     * @return application ID property
     */
    @Input
    public abstract Property<String> getApplicationId();

    /**
     * Name of the Android variant being built.
     *
     * @return variant name property
     */
    @Input
    public abstract Property<String> getVariantName();

    /**
     * Shared Lionscope plugin and SDK version.
     *
     * @return plugin version property
     */
    @Input
    public abstract Property<String> getPluginVersion();

    /**
     * Package prefixes excluded from automatic network capture ({@code lionscope.network.excludePackages}).
     *
     * @return excluded package prefixes
     */
    @Input
    public abstract SetProperty<String> getNetworkExcludePackages();

    /**
     * Host names excluded from network body capture ({@code lionscope.network.excludeHosts}).
     *
     * @return excluded host names
     */
    @Input
    public abstract SetProperty<String> getNetworkExcludeHosts();

    /**
     * Output directory for the generated {@code LionscopeBuildInfo.java} source file.
     *
     * @return generated Java source directory
     */
    @OutputDirectory
    public abstract DirectoryProperty getGeneratedSourceDir();

    /**
     * Parses the merged manifest and writes {@code LionscopeBuildInfo.java}.
     *
     * @throws IOException if the manifest cannot be read or the source cannot be written
     */
    @TaskAction
    public void generate() throws IOException {
        Path manifestPath = getMergedManifest().get().getAsFile().toPath();
        String applicationId = getApplicationId().get();
        String variantName = getVariantName().get();
        String pluginVersion = getPluginVersion().get();
        Set<String> excludePackages = getNetworkExcludePackages().getOrElse(Collections.emptySet());
        Set<String> excludeHosts = getNetworkExcludeHosts().getOrElse(Collections.emptySet());
        String mainProcessName = ManifestInspector.resolveMainProcessName(manifestPath, applicationId);

        String source = generateJavaSource(
                mainProcessName, applicationId, variantName, pluginVersion, excludePackages, excludeHosts);
        Path sourceRoot = getGeneratedSourceDir().get().getAsFile().toPath();
        Path javaFile = sourceRoot
                .resolve(LionscopePackages.INTERNAL_PACKAGE.replace('.', '/'))
                .resolve(GENERATED_CLASS_SIMPLE_NAME + ".java");
        Files.createDirectories(javaFile.getParent());
        Files.writeString(javaFile, source, StandardCharsets.UTF_8);
    }

    static String generateJavaSource(
            String mainProcessName, String applicationId, String variantName, String pluginVersion) {
        return generateJavaSource(
                mainProcessName,
                applicationId,
                variantName,
                pluginVersion,
                Collections.emptySet(),
                Collections.emptySet());
    }

    static String generateJavaSource(
            String mainProcessName,
            String applicationId,
            String variantName,
            String pluginVersion,
            Set<String> networkExcludePackages,
            Set<String> networkExcludeHosts) {
        String encodedPackages = encodeNormalizedPackages(networkExcludePackages);
        String encodedHosts = encodeNormalizedHosts(networkExcludeHosts);
        return "// Generated by Lionscope Gradle plugin (lionscopeBuildInfo); do not edit.\n"
                + "package " + LionscopePackages.INTERNAL_PACKAGE + ";\n\n"
                + "/**\n"
                + " * Build-time metadata read by the Lionscope debug SDK recorder without Context or I/O.\n"
                + " */\n"
                + "public final class " + GENERATED_CLASS_SIMPLE_NAME + " {\n\n"
                + "    /** Main process name resolved from the merged AndroidManifest.xml. */\n"
                + "    public static final String MAIN_PROCESS_NAME = \""
                + LibraryTable.escapeJava(mainProcessName)
                + "\";\n\n"
                + "    /** Application ID of the instrumented variant. */\n"
                + "    public static final String APPLICATION_ID = \""
                + LibraryTable.escapeJava(applicationId)
                + "\";\n\n"
                + "    /** Instrumented Android variant name. */\n"
                + "    public static final String VARIANT_NAME = \""
                + LibraryTable.escapeJava(variantName)
                + "\";\n\n"
                + "    /** Shared Lionscope plugin and SDK version. */\n"
                + "    public static final String PLUGIN_VERSION = \""
                + LibraryTable.escapeJava(pluginVersion)
                + "\";\n\n"
                + "    /** Package prefixes excluded from automatic network capture, newline-separated. */\n"
                + "    public static final String NETWORK_EXCLUDE_PACKAGES = \""
                + LibraryTable.escapeJava(encodedPackages)
                + "\";\n\n"
                + "    /** Host patterns excluded from network body capture (metadata only), newline-separated. */\n"
                + "    public static final String NETWORK_EXCLUDE_HOSTS = \""
                + LibraryTable.escapeJava(encodedHosts)
                + "\";\n\n"
                + "    private " + GENERATED_CLASS_SIMPLE_NAME + "() {}\n"
                + "}\n";
    }

    private static String encodeNormalizedPackages(Set<String> raw) {
        if (raw == null || raw.isEmpty()) {
            return "";
        }
        TreeSet<String> sorted = new TreeSet<>();
        for (String entry : raw) {
            if (entry == null) {
                continue;
            }
            String trimmed = entry.trim();
            while (trimmed.endsWith(".")) {
                trimmed = trimmed.substring(0, trimmed.length() - 1);
            }
            if (!trimmed.isEmpty()) {
                sorted.add(trimmed);
            }
        }
        return String.join("\n", sorted);
    }

    private static String encodeNormalizedHosts(Set<String> raw) {
        if (raw == null || raw.isEmpty()) {
            return "";
        }
        TreeSet<String> sorted = new TreeSet<>();
        for (String entry : raw) {
            if (entry == null) {
                continue;
            }
            String host = entry.trim().toLowerCase(Locale.ROOT);
            if (host.startsWith("[") && host.endsWith("]") && host.length() > 2) {
                host = host.substring(1, host.length() - 1);
            }
            while (host.endsWith(".")) {
                host = host.substring(0, host.length() - 1);
            }
            if (!host.isEmpty()) {
                sorted.add(host);
            }
        }
        return String.join("\n", sorted);
    }
}
