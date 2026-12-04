package io.github.risyadul.lionscope.gradle;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import org.gradle.api.DefaultTask;
import org.gradle.api.file.ConfigurableFileCollection;
import org.gradle.api.file.DirectoryProperty;
import org.gradle.api.file.RegularFileProperty;
import org.gradle.api.provider.ListProperty;
import org.gradle.api.tasks.CacheableTask;
import org.gradle.api.tasks.Classpath;
import org.gradle.api.tasks.Input;
import org.gradle.api.tasks.InputFiles;
import org.gradle.api.tasks.Internal;
import org.gradle.api.tasks.OutputDirectory;
import org.gradle.api.tasks.OutputFile;
import org.gradle.api.tasks.TaskAction;

/**
 * Cacheable task ({@code lionscopeLibraries<Variant>}) that scans the variant's external runtime classpath
 * artifact view and generates:
 * <ul>
 *   <li>{@code io.github.risyadul.lionscope.internal.LionscopeLibraries} (package prefix → library coordinate
 *       and version lookup class compiled into the debug APK).</li>
 *   <li>{@code libraries.json} (deterministic metadata consumed by the hook pass, method-label table, and
 *       build report without relying on visitor side effects).</li>
 * </ul>
 */
@CacheableTask
public abstract class LionscopeLibrariesTask extends DefaultTask {

    /**
     * External runtime classpath coordinates ({@code group:artifact:version}) in deterministic order for
     * relocatable build-cache fingerprinting without resolving configurations during task-graph construction.
     *
     * @return sorted list of resolved external library coordinates
     */
    @Input
    public abstract ListProperty<String> getLibraryCoordinates();

    /**
     * External runtime classpath artifacts with their Maven coordinates and classes JARs (bound lazily at
     * execution time; content and coordinates are fingerprinted by {@link #getArtifactFiles()} and
     * {@link #getLibraryCoordinates()}).
     *
     * @return list of resolved external library artifacts
     */
    @Internal
    public abstract ListProperty<LibraryArtifactInput> getArtifacts();

    /**
     * Explicit classpath file collection carrying AGP artifact-transform dependencies and normalized JAR
     * content fingerprinting across Gradle 8.0–9.x.
     *
     * @return resolved artifact files
     */
    @InputFiles
    @Classpath
    public abstract ConfigurableFileCollection getArtifactFiles();

    /**
     * Unresolved dependency and artifact/transform failure descriptions collected lazily from the lenient
     * classpath view so skipped libraries are logged as warnings rather than silently dropped. Marked
     * {@link Internal} so host-specific paths in Gradle error messages never affect build-cache relocatability.
     *
     * @return sorted list of resolution and artifact/transform failure messages (empty when clean)
     */
    @Internal
    public abstract ListProperty<String> getResolutionFailures();

    /**
     * Artifact download and transform failure descriptions from {@code ArtifactCollection.getFailures()},
     * kept {@link Internal} for cache relocatability.
     *
     * @return sorted list of artifact/transform failure messages (empty when clean)
     */
    @Internal
    public abstract ListProperty<String> getArtifactFailures();

    /**
     * Output directory for the generated {@code LionscopeLibraries.java} source file.
     *
     * @return generated Java source directory
     */
    @OutputDirectory
    public abstract DirectoryProperty getGeneratedSourceDir();

    /**
     * Output file for the machine-readable {@code libraries.json} table.
     *
     * @return metadata JSON output file
     */
    @OutputFile
    public abstract RegularFileProperty getMetadataFile();

    /**
     * Scans the classpath artifacts and writes both {@code LionscopeLibraries.java} and {@code libraries.json}.
     *
     * @throws IOException if any artifact cannot be read or output cannot be written
     */
    @TaskAction
    public void generate() throws IOException {
        for (String failure : getResolutionFailures().get()) {
            getLogger().warn(
                    "Lionscope: skipped unresolved dependency while building library table: {}", failure);
        }
        for (String failure : getArtifactFailures().get()) {
            getLogger().warn(
                    "Lionscope: skipped library artifact that failed to resolve or transform: {}", failure);
        }
        LibraryTable table = LibraryTableBuilder.build(getArtifacts().get());

        Path sourceRoot = getGeneratedSourceDir().get().getAsFile().toPath();
        Path javaFile = sourceRoot
                .resolve(LionscopePackages.INTERNAL_PACKAGE.replace('.', '/'))
                .resolve(LibraryTable.GENERATED_CLASS_SIMPLE_NAME + ".java");
        Files.createDirectories(javaFile.getParent());
        Files.writeString(javaFile, table.generateJavaSource(), StandardCharsets.UTF_8);

        Path metadataPath = getMetadataFile().get().getAsFile().toPath();
        table.writeJson(metadataPath);
    }
}
