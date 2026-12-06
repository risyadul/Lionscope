package io.github.risyadul.lionscope.gradle;

import java.util.Collections;
import javax.inject.Inject;
import org.gradle.api.model.ObjectFactory;
import org.gradle.api.provider.Property;
import org.gradle.api.provider.SetProperty;

/**
 * Method probe configuration under {@code lionscope { methods { ... } }}.
 *
 * <p>Validated at configuration time and wired into the method-probe pass, {@code LionscopeBuildInfo}, and
 * the instrumentation build report.
 */
public abstract class MethodsOptions {

    /** Default span threshold in milliseconds for app and boundary methods. */
    public static final long DEFAULT_APP_THRESHOLD_MS = 2L;
    /** Default span threshold in milliseconds for deep-scope library methods. */
    public static final long DEFAULT_DEEP_THRESHOLD_MS = 16L;
    /** Default span threshold in milliseconds for semantic spans. */
    public static final long DEFAULT_SEMANTIC_THRESHOLD_MS = 1L;
    /** Default maximum instruction count for trivial methods skipped by probes. */
    public static final int DEFAULT_TRIVIAL_MAX_INSTRUCTIONS = 12;
    /** Maximum valid span threshold in milliseconds without overflowing {@code ms * 1_000_000L}. */
    public static final long MAX_THRESHOLD_MS = Long.MAX_VALUE / 1_000_000L;

    private final Property<Boolean> enabled;
    private final SetProperty<String> disabledVariants;
    private final Property<MethodScope> scope;
    private final SetProperty<String> include;
    private final SetProperty<String> exclude;
    private final SetProperty<String> deep;
    private final Property<Long> appThresholdMs;
    private final Property<Long> deepThresholdMs;
    private final Property<Long> semanticThresholdMs;
    private final Property<Integer> trivialMaxInstructions;

    /**
     * Creates method-probe options with ADR 0005 default values.
     *
     * @param objects Gradle object factory
     */
    @Inject
    public MethodsOptions(ObjectFactory objects) {
        this.enabled = objects.property(Boolean.class).convention(true);
        this.disabledVariants = objects.setProperty(String.class).convention(Collections.emptySet());
        this.scope = objects.property(MethodScope.class).convention(MethodScope.EXTENDED);
        this.include = objects.setProperty(String.class).convention(Collections.emptySet());
        this.exclude = objects.setProperty(String.class).convention(Collections.emptySet());
        this.deep = objects.setProperty(String.class).convention(Collections.emptySet());
        this.appThresholdMs = objects.property(Long.class).convention(DEFAULT_APP_THRESHOLD_MS);
        this.deepThresholdMs = objects.property(Long.class).convention(DEFAULT_DEEP_THRESHOLD_MS);
        this.semanticThresholdMs = objects.property(Long.class).convention(DEFAULT_SEMANTIC_THRESHOLD_MS);
        this.trivialMaxInstructions = objects.property(Integer.class).convention(DEFAULT_TRIVIAL_MAX_INSTRUCTIONS);
    }

    /**
     * Whether the build-time method-probe pass is enabled for selected debuggable variants (defaults to
     * {@code true}). Setting this to {@code false} disables only method-probe injection and its packaged label
     * asset while leaving hooks, semantic spans, and the debug SDK active.
     *
     * @return method-probe enable switch
     */
    public Property<Boolean> getEnabled() {
        return enabled;
    }

    /**
     * Build type names (or full variant names) selected in {@code lionscope.variants} for which the method-probe
     * pass and its packaged label asset are disabled while hooks, semantic spans, and the debug SDK remain active.
     *
     * @return variant or build type names with method probes disabled
     */
    public SetProperty<String> getDisabledVariants() {
        return disabledVariants;
    }

    /**
     * Method probe scope ({@link MethodScope#EXTENDED}, {@link MethodScope#BOUNDARY}, or {@link MethodScope#ALL}).
     *
     * @return probe scope property
     */
    public Property<MethodScope> getScope() {
        return scope;
    }

    /**
     * Sets the probe scope from a string name ({@code extended}, {@code boundary}, or {@code all}).
     *
     * @param scopeName scope name
     */
    public void scope(String scopeName) {
        scope.set(MethodScope.parse(scopeName));
    }

    /**
     * Additional package prefixes to include in method probing.
     *
     * @return included package prefixes
     */
    public SetProperty<String> getInclude() {
        return include;
    }

    /**
     * Package prefixes to exclude from method probing.
     *
     * @return excluded package prefixes
     */
    public SetProperty<String> getExclude() {
        return exclude;
    }

    /**
     * Skipped package prefixes opted into full probing (never Lionscope's own packages).
     *
     * @return deep-probed package prefixes
     */
    public SetProperty<String> getDeep() {
        return deep;
    }

    /**
     * Minimum duration in milliseconds for app and boundary methods to emit spans.
     *
     * @return app/boundary span threshold in milliseconds
     */
    public Property<Long> getAppThresholdMs() {
        return appThresholdMs;
    }

    /**
     * Minimum duration in milliseconds for deep-scope library methods to emit spans.
     *
     * @return deep-scope span threshold in milliseconds
     */
    public Property<Long> getDeepThresholdMs() {
        return deepThresholdMs;
    }

    /**
     * Minimum duration in milliseconds for semantic spans.
     *
     * @return semantic span threshold in milliseconds
     */
    public Property<Long> getSemanticThresholdMs() {
        return semanticThresholdMs;
    }

    /**
     * Maximum bytecode instruction count for trivial methods (without invokes) to skip probing.
     *
     * @return trivial method instruction threshold
     */
    public Property<Integer> getTrivialMaxInstructions() {
        return trivialMaxInstructions;
    }
}
