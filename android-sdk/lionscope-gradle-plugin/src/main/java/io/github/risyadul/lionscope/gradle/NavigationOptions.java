package io.github.risyadul.lionscope.gradle;

import javax.inject.Inject;
import org.gradle.api.model.ObjectFactory;
import org.gradle.api.provider.Property;

/**
 * Navigation auto-tracking configuration under {@code lionscope { navigation { ... } }}.
 *
 * <p>Controls the callee-side constructor exit hook on {@code androidx.navigation.NavController} (Navigation
 * 2.7+), covering {@code rememberNavController()}, {@code NavHostController}, {@code NavHostFragment}, and
 * nested {@code NavHost}s without manual {@code Lionscope.trackNavigation(...)} calls.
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
     * Enables or disables automatic {@code NavController} tracking via {@code NavHooks.created(Object)}
     * (default {@code true}; gated on resolved AndroidX Navigation 2.7+).
     *
     * @return navigation auto-tracking toggle
     */
    public Property<Boolean> getAutoTrack() {
        return autoTrack;
    }
}
