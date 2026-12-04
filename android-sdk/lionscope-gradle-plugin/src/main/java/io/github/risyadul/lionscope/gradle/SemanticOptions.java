package io.github.risyadul.lionscope.gradle;

import javax.inject.Inject;
import org.gradle.api.model.ObjectFactory;
import org.gradle.api.provider.Property;

/**
 * Semantic hook configuration under {@code lionscope { semantic { ... } }}.
 *
 * <p>Declared by the plugin skeleton and has no bytecode effect yet; takes effect once semantic hooks
 * are added in a later issue.
 */
public abstract class SemanticOptions {

    private final Property<Boolean> sqlite;
    private final Property<Boolean> inflate;
    private final Property<Boolean> images;

    /**
     * Creates semantic hook options with all semantic hooks enabled by default.
     *
     * @param objects Gradle object factory
     */
    @Inject
    public SemanticOptions(ObjectFactory objects) {
        this.sqlite = objects.property(Boolean.class).convention(true);
        this.inflate = objects.property(Boolean.class).convention(true);
        this.images = objects.property(Boolean.class).convention(true);
    }

    /**
     * Planned toggle for SupportSQLite statement span hooks (takes effect in the semantic hooks issue).
     *
     * @return SQLite hook toggle
     */
    public Property<Boolean> getSqlite() {
        return sqlite;
    }

    /**
     * Planned toggle for layout inflation call-site span hooks (takes effect in the semantic hooks issue).
     *
     * @return inflate hook toggle
     */
    public Property<Boolean> getInflate() {
        return inflate;
    }

    /**
     * Planned toggle for image loader (Glide/Coil) span hooks (takes effect in the semantic hooks issue).
     *
     * @return image loader hook toggle
     */
    public Property<Boolean> getImages() {
        return images;
    }
}
