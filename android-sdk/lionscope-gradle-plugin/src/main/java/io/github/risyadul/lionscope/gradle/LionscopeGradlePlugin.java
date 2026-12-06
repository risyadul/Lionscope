package io.github.risyadul.lionscope.gradle;

import com.android.build.api.artifact.ScopedArtifact;
import com.android.build.api.artifact.SingleArtifact;
import com.android.build.api.dsl.ApplicationBuildType;
import com.android.build.api.instrumentation.FramesComputationMode;
import com.android.build.api.instrumentation.InstrumentationScope;
import com.android.build.api.variant.ApplicationAndroidComponentsExtension;
import com.android.build.api.variant.ApplicationVariant;
import com.android.build.api.variant.ScopedArtifacts;
import com.android.build.api.variant.SourceDirectories;
import io.github.risyadul.lionscope.gradle.hooks.ClassHook;
import io.github.risyadul.lionscope.gradle.hooks.HookClassVisitorFactory;
import io.github.risyadul.lionscope.gradle.hooks.HookRegistry;
import io.github.risyadul.lionscope.gradle.probes.ProbeClassVisitorFactory;
import io.github.risyadul.lionscope.gradle.probes.ProbeConfig;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.TreeSet;
import java.util.concurrent.atomic.AtomicBoolean;
import kotlin.Unit;
import org.gradle.api.GradleException;
import org.gradle.api.Plugin;
import org.gradle.api.Project;
import org.gradle.api.artifacts.ArtifactCollection;
import org.gradle.api.artifacts.ArtifactView;
import org.gradle.api.artifacts.Configuration;
import org.gradle.api.artifacts.Dependency;
import org.gradle.api.artifacts.DependencyConstraint;
import org.gradle.api.artifacts.ExternalModuleDependency;
import org.gradle.api.artifacts.component.ComponentIdentifier;
import org.gradle.api.artifacts.component.ModuleComponentIdentifier;
import org.gradle.api.artifacts.result.DependencyResult;
import org.gradle.api.artifacts.result.ResolvedArtifactResult;
import org.gradle.api.artifacts.result.ResolvedComponentResult;
import org.gradle.api.artifacts.result.ResolvedDependencyResult;
import org.gradle.api.artifacts.result.UnresolvedDependencyResult;
import org.gradle.api.attributes.Attribute;
import org.gradle.api.provider.Property;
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

    private static final Attribute<String> ARTIFACT_TYPE = Attribute.of("artifactType", String.class);
    private static final String ANDROID_CLASSES_JAR = "android-classes-jar";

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
        Set<String> selectedVariantNames = new TreeSet<>();
        Set<String> selectedBuildTypeNames = new TreeSet<>();
        MissingSdkRepositoryAction missingRepoAction = new MissingSdkRepositoryAction(pluginVersion, isOffline);
        Property<Boolean> sentryPluginApplied =
                project.getObjects().property(Boolean.class).convention(false);
        project.getPluginManager().withPlugin("io.sentry.android.gradle", applied -> sentryPluginApplied.set(true));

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
            if (selected) {
                selectedVariantNames.add(variant.getName());
                if (variant.getBuildType() != null) {
                    selectedBuildTypeNames.add(variant.getBuildType());
                }
            }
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
            TaskProvider<LionscopeVerifySdkRepositoryTask> verifySdkTask = null;
            if (addDependencies) {
                // Never wire the full debug SDK into a non-debuggable variant.
                wireVariantDependency(project, variant, selected && debuggable, pluginVersion);
                if (enabled) {
                    verifySdkTask = registerRepositoryCheckTask(project, variant, missingRepoAction);
                }
            }

            if (selected && debuggable) {
                if (enabled) {
                    registerManifestCheckTask(project, variant);
                    TaskProvider<LionscopeLibrariesTask> librariesTask =
                            registerLibrariesTask(project, variant, verifySdkTask);
                    registerBuildInfoTask(project, variant, extension, pluginVersion);
                    registerHookPass(variant, extension, librariesTask);
                    registerProbePass(androidComponents, variant, extension, librariesTask, sentryPluginApplied);
                    registerMethodLabelsTask(project, variant, extension, librariesTask);
                    registerBuildReportTask(project, variant, extension, librariesTask, pluginVersion);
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
            Set<String> disabledProbeVariants = extension.getMethods().getDisabledVariants().get();
            for (String name : disabledProbeVariants) {
                if (!configured.contains(name)
                        && !selectedVariantNames.contains(name)
                        && !selectedBuildTypeNames.contains(name)) {
                    throw new GradleException(
                            "Unknown or unselected Lionscope variant or build type '"
                                    + name
                                    + "' in lionscope { methods { disabledVariants } }. Selected variants: "
                                    + selectedVariantNames
                                    + "; selected build types: "
                                    + selectedBuildTypeNames
                                    + ".");
                }
            }
        });
    }

    private static TaskProvider<LionscopeVerifySdkRepositoryTask> registerRepositoryCheckTask(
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
        return checkTask;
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
        validateThresholdMs("appThresholdMs", methods.getAppThresholdMs().get());
        validateThresholdMs("deepThresholdMs", methods.getDeepThresholdMs().get());
        validateThresholdMs("semanticThresholdMs", methods.getSemanticThresholdMs().get());
        if (methods.getTrivialMaxInstructions().get() < 0) {
            throw new GradleException("lionscope.methods.trivialMaxInstructions must be non-negative.");
        }
    }

    private static void validateThresholdMs(String name, long value) {
        if (value < 0 || value > MethodsOptions.MAX_THRESHOLD_MS) {
            throw new GradleException(
                    "Lionscope method span threshold '"
                            + name
                            + "' must be between 0 and "
                            + MethodsOptions.MAX_THRESHOLD_MS
                            + " ms (got "
                            + value
                            + ").");
        }
    }

    private static boolean isMethodsEnabledForVariant(ApplicationVariant variant, MethodsOptions methods) {
        if (!Boolean.TRUE.equals(methods.getEnabled().get())) {
            return false;
        }
        return !isVariantSelected(variant, methods.getDisabledVariants().get());
    }

    private static boolean isLionscopeOwnPackage(String pkg) {
        return LionscopePackages.isOwnSdkPackagePrefix(pkg);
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

    private static TaskProvider<LionscopeLibrariesTask> registerLibrariesTask(
            Project project,
            ApplicationVariant variant,
            TaskProvider<LionscopeVerifySdkRepositoryTask> verifySdkTask) {
        String capVariant = capitalize(variant.getName());
        ArtifactView classesView = variant.getRuntimeConfiguration().getIncoming().artifactView(view -> {
            view.attributes(attrs -> attrs.attribute(ARTIFACT_TYPE, ANDROID_CLASSES_JAR));
            view.componentFilter(LionscopeGradlePlugin::isExternalModuleComponent);
            view.setLenient(true);
        });
        ArtifactCollection artifactCollection = classesView.getArtifacts();
        Provider<List<LibraryArtifactInput>> artifactsProvider =
                artifactCollection.getResolvedArtifacts().map(LionscopeGradlePlugin::toLibraryArtifactInputs);
        Provider<List<String>> coordinatesProvider =
                artifactsProvider.map(LionscopeGradlePlugin::toLibraryCoordinateKeys);
        Provider<List<String>> resolutionFailuresProvider = variant.getRuntimeConfiguration()
                .getIncoming()
                .getResolutionResult()
                .getRootComponent()
                .map(LionscopeGradlePlugin::collectUnresolvedLibraries);
        Provider<List<String>> artifactFailuresProvider =
                project.getProviders().provider(() -> collectArtifactFailures(artifactCollection));

        TaskProvider<LionscopeLibrariesTask> librariesTask =
                project.getTasks().register("lionscopeLibraries" + capVariant, LionscopeLibrariesTask.class, task -> {
                    task.setGroup("lionscope");
                    task.setDescription(
                            "Generates the package-to-library table and metadata for variant '"
                                    + variant.getName()
                                    + "'.");
                    if (verifySdkTask != null) {
                        task.dependsOn(verifySdkTask);
                    }
                    task.getLibraryCoordinates().set(coordinatesProvider);
                    task.getResolutionFailures().set(resolutionFailuresProvider);
                    task.getArtifactFailures().set(artifactFailuresProvider);
                    task.getArtifacts().set(artifactsProvider);
                    task.getArtifactFiles().from(artifactCollection.getArtifactFiles());
                    task.getMetadataFile()
                            .set(project.getLayout()
                                    .getBuildDirectory()
                                    .file("intermediates/lionscope/" + variant.getName() + "/libraries.json"));
                });

        SourceDirectories.Flat javaSources = variant.getSources().getJava();
        if (javaSources != null) {
            javaSources.addGeneratedSourceDirectory(librariesTask, LionscopeLibrariesTask::getGeneratedSourceDir);
        }
        return librariesTask;
    }

    private static boolean isExternalModuleComponent(ComponentIdentifier id) {
        return id instanceof ModuleComponentIdentifier;
    }

    private static List<LibraryArtifactInput> toLibraryArtifactInputs(Set<ResolvedArtifactResult> resolved) {
        List<LibraryArtifactInput> inputs = new ArrayList<>(resolved.size());
        for (ResolvedArtifactResult result : resolved) {
            ComponentIdentifier id = result.getId().getComponentIdentifier();
            if (id instanceof ModuleComponentIdentifier moduleId) {
                inputs.add(new LibraryArtifactInput(
                        moduleId.getGroup(), moduleId.getModule(), moduleId.getVersion(), result.getFile()));
            }
        }
        Collections.sort(inputs);
        return inputs;
    }

    private static List<String> toLibraryCoordinateKeys(List<LibraryArtifactInput> inputs) {
        List<String> keys = new ArrayList<>(inputs.size());
        for (LibraryArtifactInput input : inputs) {
            keys.add(input.getGroup() + ":" + input.getArtifact() + ":" + input.getVersion());
        }
        return keys;
    }

    static List<String> collectArtifactFailures(ArtifactCollection collection) {
        if (collection == null) {
            return Collections.emptyList();
        }
        Set<String> failures = new TreeSet<>();
        for (Throwable failure : collection.getFailures()) {
            if (failure == null) {
                continue;
            }
            String message = failure.getMessage();
            Throwable cause = failure.getCause();
            if (cause != null && cause.getMessage() != null && !cause.getMessage().isEmpty()) {
                if (message == null || message.isEmpty()) {
                    message = cause.getMessage();
                } else if (!message.contains(cause.getMessage())) {
                    message = message + " (" + cause.getMessage() + ")";
                }
            }
            if (message == null || message.isEmpty()) {
                message = failure.getClass().getSimpleName();
            }
            failures.add(message);
        }
        return new ArrayList<>(failures);
    }

    static List<String> collectUnresolvedLibraries(ResolvedComponentResult root) {
        if (root == null) {
            return Collections.emptyList();
        }
        Set<ComponentIdentifier> visited = new HashSet<>();
        Set<String> failures = new TreeSet<>();
        collectUnresolvedRecursive(root, visited, failures);
        return new ArrayList<>(failures);
    }

    private static void collectUnresolvedRecursive(
            ResolvedComponentResult component, Set<ComponentIdentifier> visited, Set<String> out) {
        if (!visited.add(component.getId())) {
            return;
        }
        for (DependencyResult dep : component.getDependencies()) {
            if (dep instanceof UnresolvedDependencyResult unresolved) {
                String requested = unresolved.getRequested().getDisplayName();
                Throwable failure = unresolved.getFailure();
                String reason = failure != null && failure.getMessage() != null
                        ? failure.getMessage()
                        : "resolution failed";
                out.add(requested + " (" + reason + ")");
            } else if (dep instanceof ResolvedDependencyResult resolved) {
                collectUnresolvedRecursive(resolved.getSelected(), visited, out);
            }
        }
    }

    private static void registerBuildInfoTask(
            Project project,
            ApplicationVariant variant,
            LionscopeExtension extension,
            String pluginVersion) {
        String capVariant = capitalize(variant.getName());
        NetworkOptions network = extension.getNetwork();
        MethodsOptions methods = extension.getMethods();
        TaskProvider<LionscopeBuildInfoTask> buildInfoTask =
                project.getTasks().register("lionscopeBuildInfo" + capVariant, LionscopeBuildInfoTask.class, task -> {
                    task.setGroup("lionscope");
                    task.setDescription(
                            "Generates LionscopeBuildInfo (main process name, network exclusions, scope, and span thresholds) for variant '"
                                    + variant.getName()
                                    + "'.");
                    task.getMergedManifest().set(variant.getArtifacts().get(SingleArtifact.MERGED_MANIFEST.INSTANCE));
                    task.getApplicationId().set(variant.getApplicationId());
                    task.getVariantName().set(variant.getName());
                    task.getPluginVersion().set(pluginVersion);
                    task.getNetworkExcludePackages().set(network.getExcludePackages());
                    task.getNetworkExcludeHosts().set(network.getExcludeHosts());
                    task.getMethodsEnabled().set(isMethodsEnabledForVariant(variant, methods));
                    task.getMethodScope().set(methods.getScope());
                    task.getAppThresholdMs().set(methods.getAppThresholdMs());
                    task.getDeepThresholdMs().set(methods.getDeepThresholdMs());
                    task.getSemanticThresholdMs().set(methods.getSemanticThresholdMs());
                });

        SourceDirectories.Flat javaSources = variant.getSources().getJava();
        if (javaSources != null) {
            javaSources.addGeneratedSourceDirectory(buildInfoTask, LionscopeBuildInfoTask::getGeneratedSourceDir);
        }
    }

    private static void registerHookPass(
            ApplicationVariant variant,
            LionscopeExtension extension,
            TaskProvider<LionscopeLibrariesTask> librariesTask) {
        boolean anyHookEnabled = false;
        for (ClassHook hook : HookRegistry.defaultRegistry().getHooks()) {
            if (hook.isDslEnabled(extension)) {
                anyHookEnabled = true;
                break;
            }
        }
        if (!anyHookEnabled) {
            // Avoid running AGP's ASM transform across every dependency when no registered hooks are enabled.
            return;
        }
        NetworkOptions network = extension.getNetwork();
        StorageOptions storage = extension.getStorage();
        NavigationOptions navigation = extension.getNavigation();
        SemanticOptions semantic = extension.getSemantic();

        variant.getInstrumentation()
                .transformClassesWith(HookClassVisitorFactory.class, InstrumentationScope.ALL, params -> {
                    params.getNetworkOkhttp().set(network.getOkhttp());
                    params.getNetworkHttpUrlConnection().set(network.getHttpUrlConnection());
                    params.getUrlOpenConnection().set(network.getUrlOpenConnection());
                    params.getUrlOpenConnectionProxy().set(network.getUrlOpenConnectionProxy());
                    params.getUrlOpenStream().set(network.getUrlOpenStream());
                    params.getNetworkExcludePackages().set(network.getExcludePackages());
                    params.getNetworkExcludeHosts().set(network.getExcludeHosts());
                    params.getStorageAutoRegister().set(storage.getAutoRegister());
                    params.getNavigationAutoTrack().set(navigation.getAutoTrack());
                    params.getSemanticSqlite().set(semantic.getSqlite());
                    params.getSemanticInflate().set(semantic.getInflate());
                    params.getSemanticImages().set(semantic.getImages());
                    params.getLibrariesFile().set(librariesTask.flatMap(LionscopeLibrariesTask::getMetadataFile));
                    return Unit.INSTANCE;
                });
        variant.getInstrumentation()
                .setAsmFramesComputationMode(FramesComputationMode.COMPUTE_FRAMES_FOR_INSTRUMENTED_METHODS);
    }

    private static void registerProbePass(
            ApplicationAndroidComponentsExtension androidComponents,
            ApplicationVariant variant,
            LionscopeExtension extension,
            TaskProvider<LionscopeLibrariesTask> librariesTask,
            Property<Boolean> sentryPluginApplied) {
        MethodsOptions methods = extension.getMethods();
        if (!isMethodsEnabledForVariant(variant, methods)) {
            return;
        }
        variant.getInstrumentation()
                .transformClassesWith(ProbeClassVisitorFactory.class, InstrumentationScope.ALL, params -> {
                    params.getScope().set(methods.getScope());
                    params.getInclude().set(methods.getInclude());
                    params.getExclude().set(methods.getExclude());
                    params.getDeep().set(methods.getDeep());
                    params.getTrivialMaxInstructions().set(methods.getTrivialMaxInstructions());
                    params.getMaxInstructions().set(ProbeConfig.DEFAULT_MAX_INSTRUCTIONS);
                    params.getSkipComposable().set(true);
                    params.getLibrariesFile().set(librariesTask.flatMap(LionscopeLibrariesTask::getMetadataFile));
                    params.getBootClasspath().from(androidComponents.getSdkComponents().getBootClasspath());
                    params.getSentryPluginApplied().set(sentryPluginApplied);
                    return Unit.INSTANCE;
                });
        variant.getInstrumentation()
                .setAsmFramesComputationMode(FramesComputationMode.COMPUTE_FRAMES_FOR_INSTRUMENTED_METHODS);
    }

    private static void registerMethodLabelsTask(
            Project project,
            ApplicationVariant variant,
            LionscopeExtension extension,
            TaskProvider<LionscopeLibrariesTask> librariesTask) {
        boolean probesEnabled = isMethodsEnabledForVariant(variant, extension.getMethods());
        String capVariant = capitalize(variant.getName());
        TaskProvider<LionscopeMethodLabelsTask> labelsTask = project.getTasks()
                .register("lionscopeMethodLabels" + capVariant, LionscopeMethodLabelsTask.class, task -> {
                    task.setGroup("lionscope");
                    task.setDescription(
                            "Generates the cache-safe method id-to-label table for variant '"
                                    + variant.getName()
                                    + "'.");
                    task.getLibrariesFile().set(librariesTask.flatMap(LionscopeLibrariesTask::getMetadataFile));
                    task.getProbesOnly().set(true);
                    task.getOutputFile()
                            .set(project.getLayout()
                                    .getBuildDirectory()
                                    .file("outputs/lionscope/" + variant.getName() + "/method-labels.tsv"));
                });

        variant.getArtifacts()
                .forScope(ScopedArtifacts.Scope.ALL)
                .use(labelsTask)
                .toGet(
                        ScopedArtifact.CLASSES.INSTANCE,
                        LionscopeMethodLabelsTask::getAllJars,
                        LionscopeMethodLabelsTask::getAllDirs);

        if (probesEnabled) {
            SourceDirectories.Layered assets = variant.getSources().getAssets();
            if (assets != null) {
                assets.addGeneratedSourceDirectory(labelsTask, LionscopeMethodLabelsTask::getGeneratedAssetsDir);
            }
        }

        String assembleName = "assemble" + capVariant;
        String bundleName = "bundle" + capVariant;
        project.getTasks()
                .matching(task -> assembleName.equals(task.getName()) || bundleName.equals(task.getName()))
                .configureEach(task -> task.dependsOn(labelsTask));
    }

    private static void registerBuildReportTask(
            Project project,
            ApplicationVariant variant,
            LionscopeExtension extension,
            TaskProvider<LionscopeLibrariesTask> librariesTask,
            String pluginVersion) {
        String capVariant = capitalize(variant.getName());
        NetworkOptions network = extension.getNetwork();
        StorageOptions storage = extension.getStorage();
        NavigationOptions navigation = extension.getNavigation();
        SemanticOptions semantic = extension.getSemantic();
        MethodsOptions methods = extension.getMethods();

        TaskProvider<LionscopeBuildReportTask> reportTask = project.getTasks()
                .register("lionscopeReport" + capVariant, LionscopeBuildReportTask.class, task -> {
                    task.setGroup("reporting");
                    task.setDescription(
                            "Writes the Lionscope instrumentation build report (hook counts, method probes, "
                                    + "missed call sites, and unhooked libraries) for variant '"
                                    + variant.getName()
                                    + "'.");
                    task.getVariantName().set(variant.getName());
                    task.getPluginVersion().set(pluginVersion);
                    task.getNetworkOkhttp().set(network.getOkhttp());
                    task.getNetworkHttpUrlConnection().set(network.getHttpUrlConnection());
                    task.getStorageAutoRegister().set(storage.getAutoRegister());
                    task.getNavigationAutoTrack().set(navigation.getAutoTrack());
                    task.getSemanticSqlite().set(semantic.getSqlite());
                    task.getSemanticInflate().set(semantic.getInflate());
                    task.getSemanticImages().set(semantic.getImages());
                    task.getMethodsEnabled().set(isMethodsEnabledForVariant(variant, methods));
                    task.getMethodScope().set(methods.getScope());
                    task.getAppThresholdMs().set(methods.getAppThresholdMs());
                    task.getDeepThresholdMs().set(methods.getDeepThresholdMs());
                    task.getSemanticThresholdMs().set(methods.getSemanticThresholdMs());
                    task.getLibrariesFile().set(librariesTask.flatMap(LionscopeLibrariesTask::getMetadataFile));
                    task.getTextReportFile()
                            .set(project.getLayout()
                                    .getBuildDirectory()
                                    .file("reports/lionscope/instrumentation-report-" + variant.getName() + ".txt"));
                    task.getJsonReportFile()
                            .set(project.getLayout()
                                    .getBuildDirectory()
                                    .file("reports/lionscope/instrumentation-report-" + variant.getName() + ".json"));
                });

        variant.getArtifacts()
                .forScope(ScopedArtifacts.Scope.ALL)
                .use(reportTask)
                .toGet(
                        ScopedArtifact.CLASSES.INSTANCE,
                        LionscopeBuildReportTask::getAllJars,
                        LionscopeBuildReportTask::getAllDirs);

        String assembleName = "assemble" + capVariant;
        String bundleName = "bundle" + capVariant;
        project.getTasks()
                .matching(task -> assembleName.equals(task.getName()) || bundleName.equals(task.getName()))
                .configureEach(task -> task.dependsOn(reportTask));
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
