package io.github.risyadul.lionscope.gradle.compat;

import java.nio.file.Path;
import java.util.Collections;
import java.util.List;
import org.gradle.testkit.runner.BuildResult;

/**
 * Structured output of one compatibility harness run, passed to plugin assertions and later hook PR checks.
 */
public final class CompatBuildResult {

    private final CompatScenario scenario;
    private final BuildResult gradleResult;
    private final Path projectDir;
    private final Path debugApk;
    private final CompatDexInspector dex;
    private final List<String> registeredAsmVisitors;
    private final List<String> runtimeProbeObservations;
    private final List<String> executedTaskPaths;
    private final List<String> d8Warnings;
    private final long durationMs;

    public CompatBuildResult(
            CompatScenario scenario,
            BuildResult gradleResult,
            Path projectDir,
            Path debugApk,
            CompatDexInspector dex,
            List<String> registeredAsmVisitors,
            List<String> runtimeProbeObservations,
            List<String> executedTaskPaths,
            List<String> d8Warnings,
            long durationMs) {
        this.scenario = scenario;
        this.gradleResult = gradleResult;
        this.projectDir = projectDir;
        this.debugApk = debugApk;
        this.dex = dex;
        this.registeredAsmVisitors = Collections.unmodifiableList(registeredAsmVisitors);
        this.runtimeProbeObservations = Collections.unmodifiableList(runtimeProbeObservations);
        this.executedTaskPaths = Collections.unmodifiableList(executedTaskPaths);
        this.d8Warnings = Collections.unmodifiableList(d8Warnings);
        this.durationMs = durationMs;
    }

    public CompatScenario scenario() {
        return scenario;
    }

    public BuildResult gradleResult() {
        return gradleResult;
    }

    public Path projectDir() {
        return projectDir;
    }

    public Path debugApk() {
        return debugApk;
    }

    public CompatDexInspector dex() {
        return dex;
    }

    /**
     * Ordered list of {@code AsmClassVisitorFactory} class names from AGP's {@code TransformClassesWithAsmTask}
     * {@code visitorsList} property for {@code debug}.
     */
    public List<String> registeredAsmVisitors() {
        return registeredAsmVisitors;
    }

    /**
     * Runtime bytecode observations emitted by the Lionscope-slot ASM observer visitor while AGP transformed
     * the fixture classes (records what method invocations and superclasses Lionscope's slot actually saw).
     */
    public List<String> runtimeProbeObservations() {
        return runtimeProbeObservations;
    }

    public List<String> executedTaskPaths() {
        return executedTaskPaths;
    }

    public List<String> d8Warnings() {
        return d8Warnings;
    }

    public long durationMs() {
        return durationMs;
    }
}
