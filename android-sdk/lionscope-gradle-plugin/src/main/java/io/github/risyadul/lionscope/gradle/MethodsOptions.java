package io.github.risyadul.lionscope.gradle;

import java.util.Collections;
import javax.inject.Inject;
import org.gradle.api.model.ObjectFactory;
import org.gradle.api.provider.Property;
import org.gradle.api.provider.SetProperty;

/**
 * Method probe configuration under {@code lionscope { methods { ... } }}.
 *
 * <p>Validated at configuration time by the plugin skeleton; probe injection takes effect in later issues.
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
