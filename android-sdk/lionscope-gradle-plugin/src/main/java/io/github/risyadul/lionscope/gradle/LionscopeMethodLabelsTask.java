package io.github.risyadul.lionscope.gradle;

import java.io.File;
import java.io.IOException;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import org.gradle.api.DefaultTask;
import org.gradle.api.file.Directory;
import org.gradle.api.file.DirectoryProperty;
import org.gradle.api.file.RegularFile;
import org.gradle.api.file.RegularFileProperty;
import org.gradle.api.provider.ListProperty;
import org.gradle.api.provider.Property;
import org.gradle.api.tasks.CacheableTask;
import org.gradle.api.tasks.Classpath;
import org.gradle.api.tasks.Input;
import org.gradle.api.tasks.InputFile;
import org.gradle.api.tasks.InputFiles;
import org.gradle.api.tasks.Optional;
import org.gradle.api.tasks.OutputDirectory;
import org.gradle.api.tasks.OutputFile;
import org.gradle.api.tasks.PathSensitive;
import org.gradle.api.tasks.PathSensitivity;
import org.gradle.api.tasks.TaskAction;

/**
 * Cacheable task ({@code lionscopeMethodLabels<Variant>}) that scans the variant's complete class outputs
 * ({@code ScopedArtifact.CLASSES} in {@code Scope.ALL}) and writes:
 * <ul>
 *   <li>{@code build/outputs/lionscope/<variant>/method-labels.tsv} (plain UTF-8 TSV for inspection/tooling).</li>
 *   <li>{@code assets/lionscope/method-labels.tsv} via {@link #getGeneratedAssetsDir()} (DEFLATE-compressed
 *       by AGP into instrumented debug APKs for on-device resolution by the SDK recorder).</li>
 * </ul>
 *
 * <p>Because this task reads the class artifacts directly rather than accumulating state as a side effect
 * of an ASM visitor, the table remains complete even when ASM class transforms are served from Gradle's
 * build cache.
 */
@CacheableTask
public abstract class LionscopeMethodLabelsTask extends DefaultTask {

    /**
     * All class JARs for this variant (wired via {@code ScopedArtifacts.Scope.ALL} {@code toGet}).
     *
     * @return list of class JAR files
     */
    @InputFiles
    @Classpath
    public abstract ListProperty<RegularFile> getAllJars();

    /**
     * All class directories for this variant (wired via {@code ScopedArtifacts.Scope.ALL} {@code toGet}).
     *
     * @return list of class directories
     */
    @InputFiles
    @Classpath
    public abstract ListProperty<Directory> getAllDirs();

    /**
     * Machine-readable {@code libraries.json} produced by {@link LionscopeLibrariesTask}.
     *
     * @return libraries metadata file
     */
    @InputFile
    @PathSensitive(PathSensitivity.NONE)
    public abstract RegularFileProperty getLibrariesFile();

    /**
     * When {@code true}, includes only methods that actually received a Lionscope method probe exit call
     * ({@code Probe.o}/{@code Probe.co}). When {@code false} (method probes inactive), scans all concrete
     * non-Lionscope methods.
     *
     * @return whether to filter to probed methods only
     */
    @Input
    public abstract Property<Boolean> getProbesOnly();

    /**
     * Output path for the deterministic plain-text {@code method-labels.tsv} table.
     *
     * @return output TSV file
     */
    @OutputFile
    public abstract RegularFileProperty getOutputFile();

    /**
     * Optional generated Android assets directory containing {@code lionscope/method-labels.tsv}, wired into
     * {@code variant.sources.assets} only when method probes are active on an instrumented debug variant.
     *
     * @return generated assets root directory
     */
    @Optional
    @OutputDirectory
    public abstract DirectoryProperty getGeneratedAssetsDir();

    /**
     * Scans all variant classes and writes the build-output TSV (and the packaged Android asset when wired).
     *
     * @throws IOException if inputs cannot be read or outputs cannot be written
     */
    @TaskAction
    public void generate() throws IOException {
        LibraryTable libraryTable = LibraryTable.readJson(getLibrariesFile().get().getAsFile().toPath());
        List<File> jars = new ArrayList<>();
        for (RegularFile rf : getAllJars().get()) {
            jars.add(rf.getAsFile());
        }
        List<File> dirs = new ArrayList<>();
        for (Directory dir : getAllDirs().get()) {
            dirs.add(dir.getAsFile());
        }
        boolean probesOnly = getProbesOnly().get();
        MethodLabelTable table = probesOnly
                ? MethodLabelCollector.collectProbed(jars, dirs, libraryTable)
                : MethodLabelCollector.collect(jars, dirs, libraryTable, MethodLabelFilter.ALL_CONCRETE);
        Path out = getOutputFile().get().getAsFile().toPath();
        table.writeTsv(out);

        if (getGeneratedAssetsDir().isPresent()) {
            Path assetsRoot = getGeneratedAssetsDir().get().getAsFile().toPath();
            Path packagedAsset = assetsRoot.resolve(MethodLabelTable.PACKAGED_ASSET_RELATIVE_PATH);
            table.writeTsv(packagedAsset);
        }
    }
}
