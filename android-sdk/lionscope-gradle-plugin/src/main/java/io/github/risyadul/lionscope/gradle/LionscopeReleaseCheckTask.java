package io.github.risyadul.lionscope.gradle;

import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Locale;
import java.util.stream.Stream;
import org.gradle.api.DefaultTask;
import org.gradle.api.GradleException;
import org.gradle.api.file.DirectoryProperty;
import org.gradle.api.file.RegularFileProperty;
import org.gradle.api.provider.Property;
import org.gradle.api.tasks.CacheableTask;
import org.gradle.api.tasks.Input;
import org.gradle.api.tasks.InputDirectory;
import org.gradle.api.tasks.InputFile;
import org.gradle.api.tasks.Optional;
import org.gradle.api.tasks.OutputFile;
import org.gradle.api.tasks.PathSensitive;
import org.gradle.api.tasks.PathSensitivity;
import org.gradle.api.tasks.TaskAction;

/**
 * Verifies that a non-instrumented (typically release) variant contains no injected Lionscope probe/hook calls,
 * no debug-only Lionscope classes ({@code LionscopeRuntime}, {@code LionscopeInitializer}), and no
 * {@code LionscopeInitializer} entry in the merged manifest.
 *
 * <p>{@code lionscope-noop} classes in {@code io.github.risyadul.lionscope} are allowed.
 */
@CacheableTask
public abstract class LionscopeReleaseCheckTask extends DefaultTask {

    /**
     * Name of the Android variant being checked.
     *
     * @return variant name property
     */
    @Input
    public abstract Property<String> getVariantName();

    /**
     * Directory containing the built APK(s) for this variant.
     *
     * @return APK output directory
     */
    @InputDirectory
    @PathSensitive(PathSensitivity.RELATIVE)
    @Optional
    public abstract DirectoryProperty getApkDir();

    /**
     * Optional AAB or APK file to inspect directly.
     *
     * @return optional archive file
     */
    @InputFile
    @PathSensitive(PathSensitivity.RELATIVE)
    @Optional
    public abstract RegularFileProperty getArchiveFile();

    /**
     * Merged {@code AndroidManifest.xml} for this variant.
     *
     * @return merged manifest file
     */
    @InputFile
    @PathSensitive(PathSensitivity.RELATIVE)
    public abstract RegularFileProperty getMergedManifest();

    /**
     * Verification report written when the check passes.
     *
     * @return output report file
     */
    @OutputFile
    public abstract RegularFileProperty getReportFile();

    /**
     * Runs the release safety check and fails the build if any forbidden artifact is found.
     *
     * @throws IOException if an artifact cannot be read or the report cannot be written
     */
    @TaskAction
    public void verify() throws IOException {
        List<String> violations = new ArrayList<>();
        String variant = getVariantName().get();

        Path manifestPath = getMergedManifest().get().getAsFile().toPath();
        if (ManifestInspector.hasAnyLionscopeInitializerEntry(manifestPath)) {
            violations.add(
                    "Found "
                            + ManifestInspector.LIONSCOPE_INITIALIZER
                            + " in merged manifest ("
                            + manifestPath.getFileName()
                            + "). Non-instrumented builds must not include the debug Lionscope SDK.");
        }

        List<Path> artifacts = collectDexContainers();
        if (artifacts.isEmpty()) {
            throw new GradleException(
                    "Lionscope release check for variant '"
                            + variant
                            + "' found no APK/AAB/DEX artifact to inspect.");
        }

        for (Path artifact : artifacts) {
            violations.addAll(DexInspector.inspectFile(artifact));
        }

        if (!violations.isEmpty()) {
            StringBuilder message = new StringBuilder();
            message.append("Lionscope release safety check failed for variant '")
                    .append(variant)
                    .append("':\n");
            for (String violation : violations) {
                message.append("  - ").append(violation).append('\n');
            }
            message.append(
                    "Use com.github.risyadul.Lionscope:lionscope-noop in non-instrumented builds and ensure "
                            + "Lionscope instrumentation is disabled for this variant.");
            throw new GradleException(message.toString());
        }

        File out = getReportFile().get().getAsFile();
        File parent = out.getParentFile();
        if (parent != null && !parent.exists() && !parent.mkdirs()) {
            throw new IOException("Failed to create report directory: " + parent);
        }
        StringBuilder report = new StringBuilder();
        report.append("variant=").append(variant).append('\n');
        report.append("status=OK\n");
        report.append("checkedArtifacts=").append(artifacts.size()).append('\n');
        Files.writeString(out.toPath(), report.toString(), StandardCharsets.UTF_8);
    }

    private List<Path> collectDexContainers() throws IOException {
        List<Path> found = new ArrayList<>();
        if (getArchiveFile().isPresent()) {
            Path file = getArchiveFile().get().getAsFile().toPath();
            if (Files.isRegularFile(file)) {
                found.add(file);
            }
        }
        if (getApkDir().isPresent()) {
            Path dir = getApkDir().get().getAsFile().toPath();
            if (Files.isDirectory(dir)) {
                try (Stream<Path> stream = Files.walk(dir)) {
                    stream.filter(Files::isRegularFile)
                            .filter(p -> {
                                String name = p.getFileName().toString().toLowerCase(Locale.ROOT);
                                return name.endsWith(".apk") || name.endsWith(".aab") || name.endsWith(".dex");
                            })
                            .sorted(Comparator.comparing(Path::toString))
                            .forEach(found::add);
                }
            }
        }
        return found;
    }
}
