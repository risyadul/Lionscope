package io.github.risyadul.lionscope.gradle;

import com.android.build.api.artifact.SingleArtifact;
import com.android.build.api.dsl.ApplicationBuildType;
import com.android.build.api.variant.ApplicationAndroidComponentsExtension;
import com.android.build.api.variant.ApplicationVariant;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.TreeSet;
import java.util.concurrent.atomic.AtomicBoolean;
import org.gradle.api.GradleException;
import org.gradle.api.Plugin;
import org.gradle.api.Project;
import org.gradle.api.artifacts.Configuration;
import org.gradle.api.artifacts.Dependency;
import org.gradle.api.artifacts.DependencyConstraint;
import org.gradle.api.artifacts.ExternalModuleDependency;
import org.gradle.api.provider.Provider;
import org.gradle.api.tasks.TaskProvider;

/**
 * Gradle plugin {@code io.github.risyadul.lionscope} for Android application modules.
 *
 * <p>Handles debuggable variant selection, strict SDK dependency wiring, missing-repository diagnostics,
 * merged-manifest initializer warnings, and release safety checks (for both APK and AAB outputs).
 */
public class LionscopeGradlePlugin implements Plugin<Project> {

    /** Published Gradle Plugin Portal ID. */
    public static final String PLUGIN_ID = "io.github.risyadul.lionscope";

    /** Maven group for Lionscope Android SDK artifacts on JitPack. */
    public static final String SDK_GROUP = "com.github.risyadul.Lionscope";

    /** Debug SDK artifact ID. */
    public static final String SDK_ARTIFACT = "lionscope";

    /** Release no-op SDK artifact ID. */
    public static final String SDK_NOOP_ARTIFACT = "lionscope-noop";

    /** Gradle property that disables Lionscope debug instrumentation and manifest checks for one build when {@code false}. */
    public static final String ENABLED_PROPERTY = "lionscope.enabled";

    static final String JITPACK_REPOSITORY_SNIPPET =
            "maven { url = uri(\"https://jitpack.io\"); content { includeGroup(\"com.github.risyadul.Lionscope\") } }";

    private static final String LIONSCOPE_OWN_PACKAGE = "io.github.risyadul.lionscope";

    @Override
    public void apply(Project project) {
        LionscopeExtension extension =
                project.getExtensions().create("lionscope", LionscopeExtension.class);

        project.getPlugins().withId("com.android.library", plugin -> {
            throw new GradleException(
                    "The Lionscope Gradle plugin ("
                            + PLUGIN_ID
                            + ") applies only to Android application modules (com.android.application), "
                            + "not library modules (com.android.library). Apply it to the app module instead.");
        });

        AtomicBoolean appliedToApp = new AtomicBoolean(false);
        project.getPlugins().withId("com.android.application", plugin -> {
            appliedToApp.set(true);
            configureAndroidApplication(project, extension);
        });

        project.afterEvaluate(evaluated -> {
            if (!appliedToApp.get()) {
                throw new GradleException(
                        "The Lionscope Gradle plugin ("
                                + PLUGIN_ID
                                + ") requires the Android application plugin (com.android.application).");
            }
        });
    }

    private void configureAndroidApplication(Project project, LionscopeExtension extension) {
        String pluginVersion = LionscopePluginBuild.VERSION;
        boolean isOffline = project.getGradle().getStartParameter().isOffline();
        ApplicationAndroidComponentsExtension androidComponents =
                project.getExtensions().getByType(ApplicationAndroidComponentsExtension.class);

        // Record debuggable flags from finalized DSL (stable across AGP 8.0, 8.9.1, and 9.x).
        Map<String, Boolean> buildTypeDebuggable = new LinkedHashMap<>();
        androidComponents.finalizeDsl(dsl -> {
            for (ApplicationBuildType buildType : dsl.getBuildTypes()) {
                buildTypeDebuggable.put(buildType.getName(), buildType.isDebuggable());
            }
        });

        SdkVersionEnforcementAction versionAction = new SdkVersionEnforcementAction(pluginVersion);
        project.getConfigurations().configureEach(configuration -> {
            if (configuration.isCanBeResolved()) {
                configuration.getResolutionStrategy().eachDependency(versionAction);
            }
        });

        AtomicBoolean declaredVersionsChecked = new AtomicBoolean(false);
        Set<String> seenVariantNames = new LinkedHashSet<>();
        Set<String> seenBuildTypeNames = new LinkedHashSet<>();
        MissingSdkRepositoryAction missingRepoAction = new MissingSdkRepositoryAction(pluginVersion, isOffline);

        androidComponents.onVariants(androidComponents.selector().all(), variant -> {
            validateExtensionOptions(extension);
            boolean enabled = resolveEnabled(project, extension);
            Set<String> selectedVariants = extension.getVariants().get();

            seenVariantNames.add(variant.getName());
            if (variant.getBuildType() != null) {
                seenBuildTypeNames.add(variant.getBuildType());
            }

            if (declaredVersionsChecked.compareAndSet(false, true)) {
                checkDeclaredSdkVersions(project, pluginVersion);
            }

            boolean selected = isVariantSelected(variant, selectedVariants);
            boolean debuggable = isVariantDebuggable(variant, buildTypeDebuggable);

            // Always enforce debuggable safety for selected variants, even when -Plionscope.enabled=false.
            if (selected && !debuggable) {
                throw new GradleException(
                        "Lionscope cannot instrument non-debuggable variant '"
                                + variant.getName()
                                + "' (buildType '"
                                + variant.getBuildType()
                                + "'). Only debuggable variants may be selected in lionscope { variants }.");
            }

            boolean addDependencies = extension.getAddDependencies().get();
            if (addDependencies) {
                // Never wire the full debug SDK into a non-debuggable variant.
                wireVariantDependency(project, variant, selected && debuggable, pluginVersion);
                if (enabled) {
                    registerRepositoryCheckTask(project, variant, missingRepoAction);
                }
            }

            if (selected && debuggable) {
                if (enabled) {
                    registerManifestCheckTask(project, variant);
                }
            } else {
                registerReleaseCheckTasks(project, variant);
            }
        });

        project.getGradle().projectsEvaluated(gradle -> {
            Set<String> configured = extension.getVariants().get();
            Set<String> knownBuildTypes = new TreeSet<>(buildTypeDebuggable.keySet());
            knownBuildTypes.addAll(seenBuildTypeNames);
            Set<String> knownVariants = new TreeSet<>(seenVariantNames);
            for (String name : configured) {
                if (!knownVariants.contains(name) && !knownBuildTypes.contains(name)) {
                    throw new GradleException(
                            "Unknown Lionscope variant or build type '"
                                    + name
                                    + "' in lionscope { variants }. Available build types: "
                                    + knownBuildTypes
                                    + "; available variants: "
                                    + knownVariants
                                    + ".");
                }
            }
        });
    }

    private static void registerRepositoryCheckTask(
            Project project, ApplicationVariant variant, MissingSdkRepositoryAction action) {
        String capVariant = capitalize(variant.getName());
        Provider<String> errorProvider = variant.getRuntimeConfiguration()
                .getIncoming()
                .getResolutionResult()
                .getRootComponent()
                .map(action);
        TaskProvider<LionscopeVerifySdkRepositoryTask> checkTask = project.getTasks()
                .register("lionscopeVerifySdk" + capVariant, LionscopeVerifySdkRepositoryTask.class, task -> {
                    task.setGroup("verification");
                    task.setDescription(
                            "Verifies that Lionscope SDK dependencies resolve for variant '" + variant.getName() + "'.");
                    task.getMissingRepositoryError().set(errorProvider);
                });
        String preBuildName = "pre" + capVariant + "Build";
        project.getTasks()
                .matching(task -> preBuildName.equals(task.getName()))
                .configureEach(task -> task.dependsOn(checkTask));
    }

    private void validateExtensionOptions(LionscopeExtension extension) {
        MethodsOptions methods = extension.getMethods();
        for (String pkg : methods.getDeep().get()) {
            if (isLionscopeOwnPackage(pkg)) {
                throw new GradleException(
                        "Lionscope's own package ('"
                                + pkg
                                + "') cannot be added to lionscope.methods.deep.");
            }
        }
        for (String pkg : methods.getInclude().get()) {
            if (isLionscopeOwnPackage(pkg)) {
                throw new GradleException(
                        "Lionscope's own package ('"
                                + pkg
                                + "') cannot be added to lionscope.methods.include.");
            }
        }
        if (methods.getAppThresholdMs().get() < 0
                || methods.getDeepThresholdMs().get() < 0
                || methods.getSemanticThresholdMs().get() < 0) {
            throw new GradleException("Lionscope method span thresholds must be non-negative.");
        }
        if (methods.getTrivialMaxInstructions().get() < 0) {
            throw new GradleException("lionscope.methods.trivialMaxInstructions must be non-negative.");
        }
    }

    private static boolean isLionscopeOwnPackage(String pkg) {
        if (pkg == null) {
            return false;
        }
        String normalized = pkg.trim();
        return normalized.equals(LIONSCOPE_OWN_PACKAGE)
                || normalized.startsWith(LIONSCOPE_OWN_PACKAGE + ".");
    }

    private boolean resolveEnabled(Project project, LionscopeExtension extension) {
        Provider<String> property = project.getProviders().gradleProperty(ENABLED_PROPERTY);
        if (property.isPresent()) {
            String raw = property.get().trim().toLowerCase(Locale.ROOT);
            if ("true".equals(raw)) {
                return true;
            }
            if ("false".equals(raw)) {
                return false;
            }
            throw new GradleException(
                    "Invalid value for Gradle property '"
                            + ENABLED_PROPERTY
                            + "': '"
                            + property.get()
                            + "'. Expected 'true' or 'false'.");
        }
        return extension.getEnabled().get();
    }

    private static boolean isVariantSelected(ApplicationVariant variant, Set<String> selectedVariants) {
        if (selectedVariants.contains(variant.getName())) {
            return true;
        }
        String buildType = variant.getBuildType();
        return buildType != null && selectedVariants.contains(buildType);
    }

    private static boolean isVariantDebuggable(
            ApplicationVariant variant, Map<String, Boolean> buildTypeDebuggable) {
        String buildType = variant.getBuildType();
        return buildType != null && Boolean.TRUE.equals(buildTypeDebuggable.get(buildType));
    }

    private static void wireVariantDependency(
            Project project, ApplicationVariant variant, boolean debugSdk, String pluginVersion) {
        String artifact = debugSdk ? SDK_ARTIFACT : SDK_NOOP_ARTIFACT;
        String configName = resolveImplementationConfigName(project, variant);
        String notation = SDK_GROUP + ":" + artifact + ":" + pluginVersion;
        project.getDependencies().add(configName, notation);
    }

    private static String resolveImplementationConfigName(Project project, ApplicationVariant variant) {
        String variantConfig = variant.getName() + "Implementation";
        if (project.getConfigurations().findByName(variantConfig) != null) {
            return variantConfig;
        }
        String buildType = variant.getBuildType();
        if (buildType != null) {
            String buildTypeConfig = buildType + "Implementation";
            if (project.getConfigurations().findByName(buildTypeConfig) != null) {
                return buildTypeConfig;
            }
        }
        throw new GradleException(
                "Could not find implementation configuration for Android variant '" + variant.getName() + "'.");
    }

    private static void checkDeclaredSdkVersions(Project project, String expectedVersion) {
        for (Configuration configuration : project.getConfigurations()) {
            for (Dependency dependency : configuration.getDependencies()) {
                if (dependency instanceof ExternalModuleDependency
                        && isLionscopeSdkArtifact(dependency.getGroup(), dependency.getName())) {
                    String declaredVersion = dependency.getVersion();
                    if (declaredVersion != null
                            && !declaredVersion.isEmpty()
                            && !expectedVersion.equals(declaredVersion)) {
                        throw new GradleException(
                                versionMismatchMessage(
                                        dependency.getGroup(),
                                        dependency.getName(),
                                        declaredVersion,
                                        expectedVersion));
                    }
                }
            }
            for (DependencyConstraint constraint : configuration.getDependencyConstraints()) {
                if (isLionscopeSdkArtifact(constraint.getGroup(), constraint.getName())) {
                    String declaredVersion = constraint.getVersion();
                    if (declaredVersion != null
                            && !declaredVersion.isEmpty()
                            && !expectedVersion.equals(declaredVersion)) {
                        throw new GradleException(
                                versionMismatchMessage(
                                        constraint.getGroup(),
                                        constraint.getName(),
                                        declaredVersion,
                                        expectedVersion));
                    }
                }
            }
        }
    }

    private static void registerManifestCheckTask(Project project, ApplicationVariant variant) {
        String capVariant = capitalize(variant.getName());
        String taskName = "lionscopeCheckManifest" + capVariant;
        TaskProvider<LionscopeManifestCheckTask> checkTask =
                project.getTasks().register(taskName, LionscopeManifestCheckTask.class, task -> {
                    task.setGroup("verification");
                    task.setDescription(
                            "Checks the merged manifest of variant '"
                                    + variant.getName()
                                    + "' for LionscopeInitializer and warns if it was removed.");
                    task.getVariantName().set(variant.getName());
                    task.getMergedManifest().set(variant.getArtifacts().get(SingleArtifact.MERGED_MANIFEST.INSTANCE));
                });

        String assembleName = "assemble" + capVariant;
        String bundleName = "bundle" + capVariant;
        project.getTasks()
                .matching(task -> assembleName.equals(task.getName()) || bundleName.equals(task.getName()))
                .configureEach(task -> task.dependsOn(checkTask));
    }

    private static void registerReleaseCheckTasks(Project project, ApplicationVariant variant) {
        String capVariant = capitalize(variant.getName());

        // APK check wired to assemble<Variant> (inspects SingleArtifact.APK without building AAB).
        TaskProvider<LionscopeReleaseCheckTask> apkCheckTask =
                project.getTasks().register("lionscopeCheck" + capVariant, LionscopeReleaseCheckTask.class, task -> {
                    task.setGroup("verification");
                    task.setDescription(
                            "Verifies that the packaged APK for non-instrumented variant '"
                                    + variant.getName()
                                    + "' contains no Lionscope probes, hooks, debug classes, or initializer entry.");
                    task.getVariantName().set(variant.getName());
                    task.getApkDir().set(variant.getArtifacts().get(SingleArtifact.APK.INSTANCE));
                    task.getMergedManifest().set(variant.getArtifacts().get(SingleArtifact.MERGED_MANIFEST.INSTANCE));
                    task.getReportFile()
                            .set(project.getLayout()
                                    .getBuildDirectory()
                                    .file("reports/lionscope/release-check-" + variant.getName() + ".txt"));
                });

        // AAB check wired to bundle<Variant> (inspects SingleArtifact.BUNDLE directly without building APK).
        TaskProvider<LionscopeReleaseCheckTask> bundleCheckTask =
                project.getTasks().register(
                        "lionscopeCheck" + capVariant + "Bundle", LionscopeReleaseCheckTask.class, task -> {
                            task.setGroup("verification");
                            task.setDescription(
                                    "Verifies that the packaged AAB for non-instrumented variant '"
                                            + variant.getName()
                                            + "' contains no Lionscope probes, hooks, debug classes, or initializer entry.");
                            task.getVariantName().set(variant.getName());
                            task.getArchiveFile().set(variant.getArtifacts().get(SingleArtifact.BUNDLE.INSTANCE));
                            task.getMergedManifest()
                                    .set(variant.getArtifacts().get(SingleArtifact.MERGED_MANIFEST.INSTANCE));
                            task.getReportFile()
                                    .set(project.getLayout()
                                            .getBuildDirectory()
                                            .file("reports/lionscope/release-bundle-check-"
                                                    + variant.getName()
                                                    + ".txt"));
                        });

        String assembleName = "assemble" + capVariant;
        String bundleName = "bundle" + capVariant;
        project.getTasks()
                .matching(task -> assembleName.equals(task.getName()))
                .configureEach(task -> task.dependsOn(apkCheckTask));
        project.getTasks()
                .matching(task -> bundleName.equals(task.getName()))
                .configureEach(task -> task.dependsOn(bundleCheckTask));
    }

    static boolean isLionscopeSdkArtifact(String group, String name) {
        return SDK_GROUP.equals(group) && (SDK_ARTIFACT.equals(name) || SDK_NOOP_ARTIFACT.equals(name));
    }

    static String versionMismatchMessage(
            String group, String artifact, String foundVersion, String expectedVersion) {
        return "Lionscope SDK version mismatch for "
                + group
                + ":"
                + artifact
                + ": found version '"
                + foundVersion
                + "', but Lionscope Gradle plugin ("
                + PLUGIN_ID
                + ") requires version '"
                + expectedVersion
                + "'. Update the SDK and plugin to the same version.";
    }

    private static String capitalize(String value) {
        if (value == null || value.isEmpty()) {
            return "";
        }
        return Character.toUpperCase(value.charAt(0)) + value.substring(1);
    }
}
