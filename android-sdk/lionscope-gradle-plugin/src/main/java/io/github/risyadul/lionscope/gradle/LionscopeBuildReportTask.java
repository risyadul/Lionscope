package io.github.risyadul.lionscope.gradle;

import java.io.File;
import java.io.IOException;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import org.gradle.api.DefaultTask;
import org.gradle.api.file.Directory;
import org.gradle.api.file.RegularFile;
import org.gradle.api.file.RegularFileProperty;
import org.gradle.api.provider.ListProperty;
import org.gradle.api.provider.Property;
import org.gradle.api.tasks.CacheableTask;
import org.gradle.api.tasks.Classpath;
import org.gradle.api.tasks.Input;
import org.gradle.api.tasks.InputFile;
import org.gradle.api.tasks.InputFiles;
import org.gradle.api.tasks.OutputFile;
import org.gradle.api.tasks.PathSensitive;
import org.gradle.api.tasks.PathSensitivity;
import org.gradle.api.tasks.TaskAction;

/**
 * Cacheable task ({@code lionscopeReport<Variant>}) that generates the human-readable and JSON build report
 * for an instrumented debuggable variant: hook counts, method-probe summary (scope, thresholds, probed
 * classes/methods, top probed packages), missed call sites (known third-party APM wrappers), and libraries
 * found on the classpath but not hooked (such as OkHttp 3 and Room 3).
 *
 * <p>Reads post-transform {@code ScopedArtifact.CLASSES} directly so the report stays accurate even when
 * ASM class transforms come from Gradle's build cache. Console warnings are logged when this task executes;
 * on {@code UP-TO-DATE} or {@code FROM-CACHE} builds the console warnings are skipped while the full
 * findings remain persisted in the text and JSON report files.
 */
@CacheableTask
public abstract class LionscopeBuildReportTask extends DefaultTask {

    /** @return Android variant name */
    @Input
    public abstract Property<String> getVariantName();

    /** @return Lionscope plugin version */
    @Input
    public abstract Property<String> getPluginVersion();

    /** @return whether OkHttp capture is enabled */
    @Input
    public abstract Property<Boolean> getNetworkOkhttp();

    /** @return whether HttpURLConnection capture is enabled */
    @Input
    public abstract Property<Boolean> getNetworkHttpUrlConnection();

    /** @return whether automatic Room registration is enabled */
    @Input
    public abstract Property<Boolean> getStorageAutoRegister();

    /** @return whether automatic Navigation tracking is enabled */
    @Input
    public abstract Property<Boolean> getNavigationAutoTrack();

    /** @return whether SupportSQLite semantic hooks are enabled */
    @Input
    public abstract Property<Boolean> getSemanticSqlite();

    /** @return whether layout inflation semantic hooks are enabled */
    @Input
    public abstract Property<Boolean> getSemanticInflate();

    /** @return whether image loading semantic hooks are enabled */
    @Input
    public abstract Property<Boolean> getSemanticImages();

    /** @return whether the method-probe pass is enabled for this variant */
    @Input
    public abstract Property<Boolean> getMethodsEnabled();

    /** @return configured method-probe scope */
    @Input
    public abstract Property<MethodScope> getMethodScope();

    /** @return configured app/boundary span threshold in milliseconds */
    @Input
    public abstract Property<Long> getAppThresholdMs();

    /** @return configured deep/library span threshold in milliseconds */
    @Input
    public abstract Property<Long> getDeepThresholdMs();

    /** @return configured semantic span threshold in milliseconds */
    @Input
    public abstract Property<Long> getSemanticThresholdMs();

    /** @return machine-readable {@code libraries.json} produced by {@link LionscopeLibrariesTask} */
    @InputFile
    @PathSensitive(PathSensitivity.NONE)
    public abstract RegularFileProperty getLibrariesFile();

    /** @return post-transform class JARs wired via {@code ScopedArtifacts.Scope.ALL} {@code toGet} */
    @InputFiles
    @Classpath
    public abstract ListProperty<RegularFile> getAllJars();

    /** @return post-transform class directories wired via {@code ScopedArtifacts.Scope.ALL} {@code toGet} */
    @InputFiles
    @Classpath
    public abstract ListProperty<Directory> getAllDirs();

    /** @return human-readable text build report output file */
    @OutputFile
    public abstract RegularFileProperty getTextReportFile();

    /** @return machine-readable JSON build report output file */
    @OutputFile
    public abstract RegularFileProperty getJsonReportFile();

    /**
     * Analyzes post-transform classes and the library table and writes the text and JSON reports.
     *
     * @throws IOException if any input cannot be read or output cannot be written
     */
    @TaskAction
    public void generateReport() throws IOException {
        LibraryTable libraryTable = LibraryTable.readJson(getLibrariesFile().get().getAsFile().toPath());
        List<File> jars = new ArrayList<>();
        for (RegularFile rf : getAllJars().get()) {
            jars.add(rf.getAsFile());
        }
        List<File> dirs = new ArrayList<>();
        for (Directory dir : getAllDirs().get()) {
            dirs.add(dir.getAsFile());
        }
        InstrumentationReportAnalyzer.HookSwitches switches =
                new InstrumentationReportAnalyzer.HookSwitches(
                        getNetworkOkhttp().get(),
                        getNetworkHttpUrlConnection().get(),
                        getStorageAutoRegister().get(),
                        getNavigationAutoTrack().get(),
                        getSemanticSqlite().get(),
                        getSemanticInflate().get(),
                        getSemanticImages().get());
        InstrumentationReportAnalyzer.ProbeSummaryConfig probeConfig =
                new InstrumentationReportAnalyzer.ProbeSummaryConfig(
                        getMethodsEnabled().getOrElse(true),
                        getMethodScope().getOrElse(MethodScope.EXTENDED),
                        getAppThresholdMs().getOrElse(MethodsOptions.DEFAULT_APP_THRESHOLD_MS),
                        getDeepThresholdMs().getOrElse(MethodsOptions.DEFAULT_DEEP_THRESHOLD_MS),
                        getSemanticThresholdMs().getOrElse(MethodsOptions.DEFAULT_SEMANTIC_THRESHOLD_MS));

        InstrumentationReport report = InstrumentationReportAnalyzer.analyze(
                getVariantName().get(),
                getPluginVersion().get(),
                jars,
                dirs,
                libraryTable,
                switches,
                probeConfig);

        Path textPath = getTextReportFile().get().getAsFile().toPath();
        Path jsonPath = getJsonReportFile().get().getAsFile().toPath();
        report.writeTo(textPath, jsonPath);

        InstrumentationReport.MethodProbeSummary probes = report.getMethodProbes();
        getLogger().info(
                "Lionscope report ({}): {} classes scanned, {} probed methods ({} precise, {} coarse, scope={}) "
                        + "in {} classes, {} hook sites in {} classes, {} missed call sites, {} unhooked libraries -> {}",
                report.getVariantName(),
                report.getScannedClassCount(),
                probes.getTotalProbedMethodCount(),
                probes.getPreciseMethodCount(),
                probes.getCoarseMethodCount(),
                probes.scopeName(),
                probes.getProbedClassCount(),
                report.getTotalHookSites(),
                report.getHookedClassCount(),
                report.getTotalMissedCallSites(),
                report.getUnhookedLibraries().size(),
                textPath);

        for (InstrumentationReport.UnhookedLibrary lib : report.getUnhookedLibraries()) {
            getLogger().warn(
                    "Lionscope ({}): library {} found but not hooked: {}",
                    report.getVariantName(),
                    lib.coordinateWithVersion(),
                    lib.getReason());
        }
        if (!report.getMissedCallSites().isEmpty()) {
            getLogger().warn(
                    "Lionscope ({}): detected {} call site(s) rewritten by another bytecode plugin; see {}",
                    report.getVariantName(),
                    report.getTotalMissedCallSites(),
                    textPath);
        }
    }
}
