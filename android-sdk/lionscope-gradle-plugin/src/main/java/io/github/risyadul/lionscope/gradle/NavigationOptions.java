package io.github.risyadul.lionscope.gradle;

import javax.inject.Inject;
import org.gradle.api.model.ObjectFactory;
import org.gradle.api.provider.Property;

/**
 * Navigation auto-tracking configuration under {@code lionscope { navigation { ... } }}.
 *
 * <p>Declared by the plugin skeleton and has no bytecode effect yet; takes effect once the automatic
 * {@code NavController} hook is added in a later issue.
 */
public abstract class NavigationOptions {

    private final Property<Boolean> autoTrack;

    /**
     * Creates navigation options with automatic tracking enabled by default.
     *
     * @param objects Gradle object factory
     */
    @Inject
    public NavigationOptions(ObjectFactory objects) {
        this.autoTrack = objects.property(Boolean.class).convention(true);
    }

    /**
     * Planned toggle for automatic {@code NavController} tracking (takes effect in the Navigation instrumentation issue).
     *
     * @return navigation auto-tracking toggle
     */
    public Property<Boolean> getAutoTrack() {
        return autoTrack;
    }
}
