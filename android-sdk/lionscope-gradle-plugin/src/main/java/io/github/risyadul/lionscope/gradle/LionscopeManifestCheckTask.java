package io.github.risyadul.lionscope.gradle;

import java.io.IOException;
import java.nio.file.Path;
import org.gradle.api.DefaultTask;
import org.gradle.api.file.RegularFileProperty;
import org.gradle.api.provider.Property;
import org.gradle.api.tasks.Input;
import org.gradle.api.tasks.InputFile;
import org.gradle.api.tasks.PathSensitive;
import org.gradle.api.tasks.PathSensitivity;
import org.gradle.api.tasks.TaskAction;
import org.gradle.api.tasks.UntrackedTask;

/**
 * Reads an instrumented variant's merged {@code AndroidManifest.xml} and logs a build warning
 * (never failing the build) when {@code io.github.risyadul.lionscope.LionscopeInitializer} has been
 * removed.
 *
 * <p>Marked {@link UntrackedTask} so the warning is logged on every build rather than suppressed
 * when upstream tasks are {@code UP-TO-DATE} or {@code FROM-CACHE}.
 */
@UntrackedTask(
        because = "Logs a build warning on every build when LionscopeInitializer is missing from the merged manifest")
public abstract class LionscopeManifestCheckTask extends DefaultTask {

    /**
     * Name of the Android variant being checked.
     *
     * @return variant name property
     */
    @Input
    public abstract Property<String> getVariantName();

    /**
     * Merged {@code AndroidManifest.xml} for this variant.
     *
     * @return merged manifest file
     */
    @InputFile
    @PathSensitive(PathSensitivity.RELATIVE)
    public abstract RegularFileProperty getMergedManifest();

    /**
     * Checks the merged manifest for {@code LionscopeInitializer} and warns if removed.
     *
     * @throws IOException if the manifest cannot be read
     */
    @TaskAction
    public void checkManifest() throws IOException {
        String variant = getVariantName().get();
        Path manifestPath = getMergedManifest().get().getAsFile().toPath();
        boolean present = ManifestInspector.hasActiveStartupInitializer(manifestPath);

        if (!present) {
            getLogger().warn(
                    "Lionscope warning (variant '{}'): {} is missing from the merged manifest. "
                            + "If your app removes androidx.startup.InitializationProvider, call "
                            + "Lionscope.install(context) in Application.onCreate().",
                    variant,
                    ManifestInspector.LIONSCOPE_INITIALIZER);
        }
    }
}
