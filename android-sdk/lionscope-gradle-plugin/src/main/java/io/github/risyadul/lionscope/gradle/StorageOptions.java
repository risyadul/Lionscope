package io.github.risyadul.lionscope.gradle;

import javax.inject.Inject;
import org.gradle.api.model.ObjectFactory;
import org.gradle.api.provider.Property;

/**
 * Storage auto-registration configuration under {@code lionscope { storage { ... } }}.
 *
 * <p>Declared by the plugin skeleton and has no bytecode effect yet; takes effect once the automatic
 * Room registration hook is added in a later issue.
 */
public abstract class StorageOptions {

    private final Property<Boolean> autoRegister;

    /**
     * Creates storage options with automatic registration enabled by default.
     *
     * @param objects Gradle object factory
     */
    @Inject
    public StorageOptions(ObjectFactory objects) {
        this.autoRegister = objects.property(Boolean.class).convention(true);
    }

    /**
     * Planned toggle for automatic Room 2.x database registration (takes effect in the Room instrumentation issue).
     *
     * @return Room auto-registration toggle
     */
    public Property<Boolean> getAutoRegister() {
        return autoRegister;
    }
}
