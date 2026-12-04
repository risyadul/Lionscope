package io.github.risyadul.lionscope.gradle;

import java.util.Collections;
import javax.inject.Inject;
import org.gradle.api.Action;
import org.gradle.api.model.ObjectFactory;
import org.gradle.api.provider.Property;
import org.gradle.api.provider.SetProperty;
import org.gradle.api.tasks.Nested;

/**
 * Root DSL extension registered as {@code lionscope { ... }} by {@code io.github.risyadul.lionscope}.
 */
public abstract class LionscopeExtension {

    private final Property<Boolean> enabled;
    private final SetProperty<String> variants;
    private final Property<Boolean> addDependencies;
    private final NetworkOptions network;
    private final StorageOptions storage;
    private final NavigationOptions navigation;
    private final SemanticOptions semantic;
    private final MethodsOptions methods;

    /**
     * Creates the Lionscope Gradle extension with default values.
     *
     * @param objects Gradle object factory
     */
    @Inject
    public LionscopeExtension(ObjectFactory objects) {
        this.enabled = objects.property(Boolean.class).convention(true);
        this.variants = objects.setProperty(String.class).convention(Collections.singleton("debug"));
        this.addDependencies = objects.property(Boolean.class).convention(true);
        this.network = objects.newInstance(NetworkOptions.class);
        this.storage = objects.newInstance(StorageOptions.class);
        this.navigation = objects.newInstance(NavigationOptions.class);
        this.semantic = objects.newInstance(SemanticOptions.class);
        this.methods = objects.newInstance(MethodsOptions.class);
    }

    /**
     * Enables or disables Lionscope debug instrumentation, the debug merged-manifest initializer warning, and
     * the {@code lionscopeVerifySdk<Variant>} missing-repository check. Can be overridden for a single build with
     * {@code -Plionscope.enabled=false}. Debuggable variant validation, SDK dependency wiring, strict version
     * checks, and release safety checks remain active.
     *
     * @return debug instrumentation enabled flag
     */
    public Property<Boolean> getEnabled() {
        return enabled;
    }

    /**
     * Build type names (or full variant names) selected for debug instrumentation. Defaults to {@code ["debug"]}.
     * Every selected variant must be debuggable.
     *
     * @return selected build types or variant names
     */
    public SetProperty<String> getVariants() {
        return variants;
    }

    /**
     * Whether the plugin automatically wires {@code lionscope} to instrumented variants and {@code lionscope-noop}
     * to non-instrumented variants. Defaults to {@code true}.
     *
     * @return automatic dependency wiring toggle
     */
    public Property<Boolean> getAddDependencies() {
        return addDependencies;
    }

    /**
     * Network auto-capture options.
     *
     * @return nested network options
     */
    @Nested
    public NetworkOptions getNetwork() {
        return network;
    }

    /**
     * Configures {@link #getNetwork()}.
     *
     * @param action configuration action
     */
    public void network(Action<? super NetworkOptions> action) {
        action.execute(network);
    }

    /**
     * Storage auto-registration options.
     *
     * @return nested storage options
     */
    @Nested
    public StorageOptions getStorage() {
        return storage;
    }

    /**
     * Configures {@link #getStorage()}.
     *
     * @param action configuration action
     */
    public void storage(Action<? super StorageOptions> action) {
        action.execute(storage);
    }

    /**
     * Navigation auto-tracking options.
     *
     * @return nested navigation options
     */
    @Nested
    public NavigationOptions getNavigation() {
        return navigation;
    }

    /**
     * Configures {@link #getNavigation()}.
     *
     * @param action configuration action
     */
    public void navigation(Action<? super NavigationOptions> action) {
        action.execute(navigation);
    }

    /**
     * Semantic hook options.
     *
     * @return nested semantic options
     */
    @Nested
    public SemanticOptions getSemantic() {
        return semantic;
    }

    /**
     * Configures {@link #getSemantic()}.
     *
     * @param action configuration action
     */
    public void semantic(Action<? super SemanticOptions> action) {
        action.execute(semantic);
    }

    /**
     * Method probe options.
     *
     * @return nested method-probe options
     */
    @Nested
    public MethodsOptions getMethods() {
        return methods;
    }

    /**
     * Configures {@link #getMethods()}.
     *
     * @param action configuration action
     */
    public void methods(Action<? super MethodsOptions> action) {
        action.execute(methods);
    }
}
