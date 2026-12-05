package io.github.risyadul.lionscope.gradle.hooks;

import com.android.build.api.instrumentation.InstrumentationParameters;
import org.gradle.api.file.RegularFileProperty;
import org.gradle.api.provider.Property;
import org.gradle.api.provider.SetProperty;
import org.gradle.api.tasks.Input;
import org.gradle.api.tasks.InputFile;
import org.gradle.api.tasks.PathSensitive;
import org.gradle.api.tasks.PathSensitivity;

/**
 * Cache-keyed AGP {@link InstrumentationParameters} for the shared hook pass
 * ({@link HookClassVisitorFactory}).
 *
 * <p>Every hook toggle and the generated {@code libraries.json} metadata file is declared as a Gradle
 * input so changing any option or resolved library version invalidates the instrumentation transform cache.
 */
public interface HookParameters extends InstrumentationParameters {

    /** @return whether automatic OkHttp capture is enabled */
    @Input
    Property<Boolean> getNetworkOkhttp();

    /** @return master toggle for automatic {@code HttpURLConnection} capture */
    @Input
    Property<Boolean> getNetworkHttpUrlConnection();

    /** @return switch for {@code URL.openConnection()} call-site capture */
    @Input
    Property<Boolean> getUrlOpenConnection();

    /** @return switch for {@code URL.openConnection(Proxy)} call-site capture */
    @Input
    Property<Boolean> getUrlOpenConnectionProxy();

    /** @return switch for {@code URL.openStream()} call-site capture */
    @Input
    Property<Boolean> getUrlOpenStream();

    /** @return package prefixes excluded from automatic network capture */
    @Input
    SetProperty<String> getNetworkExcludePackages();

    /** @return host names excluded from request body capture */
    @Input
    SetProperty<String> getNetworkExcludeHosts();

    /** @return whether automatic Room database registration is enabled */
    @Input
    Property<Boolean> getStorageAutoRegister();

    /** @return whether automatic Navigation tracking is enabled */
    @Input
    Property<Boolean> getNavigationAutoTrack();

    /** @return whether SupportSQLite semantic hooks are enabled */
    @Input
    Property<Boolean> getSemanticSqlite();

    /** @return whether layout inflation call-site semantic hooks are enabled */
    @Input
    Property<Boolean> getSemanticInflate();

    /** @return whether image loading (Glide/Coil) semantic hooks are enabled */
    @Input
    Property<Boolean> getSemanticImages();

    /** @return machine-readable {@code libraries.json} table produced by {@code lionscopeLibraries<Variant>} */
    @InputFile
    @PathSensitive(PathSensitivity.NONE)
    RegularFileProperty getLibrariesFile();
}
