package io.github.risyadul.lionscope.gradle.compat;

import com.android.build.api.instrumentation.FramesComputationMode;
import com.android.build.api.instrumentation.InstrumentationScope;
import com.android.build.api.variant.ApplicationAndroidComponentsExtension;
import java.io.IOException;
import java.lang.reflect.Method;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Collection;
import java.util.List;
import kotlin.Unit;
import org.gradle.api.Plugin;
import org.gradle.api.Project;
import org.gradle.api.Task;
import org.gradle.api.provider.Provider;

/**
 * Test-only Gradle plugin applied in Lionscope's apply-order slot during compatibility TestKit runs.
 *
 * <p>Performs two recordings on the {@code debug} variant:
 * <ol>
 *   <li>Registers {@link LionscopeOrderProbeVisitorFactory} to observe what bytecode reaches Lionscope's slot.</li>
 *   <li>Reads AGP's {@code TransformClassesWithAsmTask.visitorsList} at task execution time to record the exact
 *       ordered list of {@code AsmClassVisitorFactory} instances AGP wired for {@code transformDebugClassesWithAsm}.</li>
 * </ol>
 */
public class LionscopeCompatOrderProbePlugin implements Plugin<Project> {

    public static final String PLUGIN_ID = "io.github.risyadul.lionscope.compat.orderprobe";

    @Override
    public void apply(Project project) {
        Path reportDir = project.getLayout().getBuildDirectory().dir("lionscope-compat").get().getAsFile().toPath();
        Path probeFile = reportDir.resolve("runtime-probe.txt");
        Path visitorsFile = reportDir.resolve("asm-visitors.txt");

        project.getPlugins().withId("com.android.application", applied -> {
            ApplicationAndroidComponentsExtension androidComponents =
                    project.getExtensions().getByType(ApplicationAndroidComponentsExtension.class);
            androidComponents.onVariants(androidComponents.selector().withBuildType("debug"), variant -> {
                variant.getInstrumentation()
                        .transformClassesWith(
                                LionscopeOrderProbeVisitorFactory.class,
                                InstrumentationScope.ALL,
                                params -> {
                                    params.getObservationFilePath().set(probeFile.toAbsolutePath().toString());
                                    return Unit.INSTANCE;
                                });
                variant.getInstrumentation()
                        .setAsmFramesComputationMode(FramesComputationMode.COMPUTE_FRAMES_FOR_INSTRUMENTED_METHODS);
            });
        });

        project.getTasks()
                .matching(task -> "transformDebugClassesWithAsm".equals(task.getName()))
                .configureEach(task -> task.doFirst(t -> {
                    try {
                        Files.createDirectories(reportDir);
                        Files.deleteIfExists(probeFile);
                        List<String> visitors = extractVisitorClassNames(t);
                        Files.writeString(
                                visitorsFile,
                                String.join("\n", visitors) + (visitors.isEmpty() ? "" : "\n"),
                                StandardCharsets.UTF_8);
                    } catch (IOException e) {
                        throw new RuntimeException("Failed to record AGP ASM visitors list", e);
                    }
                }));
    }

    static List<String> extractVisitorClassNames(Task task) {
        List<String> names = new ArrayList<>();
        try {
            Method getter = task.getClass().getMethod("getVisitorsList");
            Object raw = getter.invoke(task);
            Object resolved = raw instanceof Provider<?> provider ? provider.getOrNull() : raw;
            if (resolved instanceof Collection<?> collection) {
                for (Object item : collection) {
                    if (item != null) {
                        names.add(normalizeFactoryClassName(item.getClass().getName()));
                    }
                }
            }
        } catch (ReflectiveOperationException e) {
            names.add("ERROR_READING_VISITORS_LIST:" + e.getClass().getSimpleName() + ":" + e.getMessage());
        }
        return names;
    }

    static String normalizeFactoryClassName(String rawClassName) {
        int decorated = rawClassName.indexOf("_Decorated");
        return decorated > 0 ? rawClassName.substring(0, decorated) : rawClassName;
    }
}
