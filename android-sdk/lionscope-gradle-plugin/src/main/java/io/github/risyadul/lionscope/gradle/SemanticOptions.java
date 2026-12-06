package io.github.risyadul.lionscope.gradle;

import javax.inject.Inject;
import org.gradle.api.model.ObjectFactory;
import org.gradle.api.provider.Property;

/**
 * Semantic hook configuration under {@code lionscope { semantic { ... } }}.
 *
 * <p>Controls SupportSQLite execution hooks ({@code SqliteHook}), layout inflation call-site hooks
 * ({@code InflateHook}), and Glide/Coil image-loader builder hooks ({@code ImageHook}).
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
     * Toggle for SupportSQLite execution span hooks on {@code FrameworkSQLiteDatabase} and
     * {@code FrameworkSQLiteStatement}.
     *
     * @return SQLite hook toggle
     */
    public Property<Boolean> getSqlite() {
        return sqlite;
    }

    /**
     * Toggle for layout inflation call-site span hooks on {@code LayoutInflater.inflate} and
     * {@code Activity.setContentView}.
     *
     * @return inflate hook toggle
     */
    public Property<Boolean> getInflate() {
        return inflate;
    }

    /**
     * Toggle for image loader (Glide 4.x, Coil 2.x, Coil 3.x) builder listener hooks.
     *
     * @return image loader hook toggle
     */
    public Property<Boolean> getImages() {
        return images;
    }
}
