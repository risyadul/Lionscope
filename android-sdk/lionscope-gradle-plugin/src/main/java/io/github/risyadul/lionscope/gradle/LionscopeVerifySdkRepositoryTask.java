package io.github.risyadul.lionscope.gradle;

import org.gradle.api.DefaultTask;
import org.gradle.api.GradleException;
import org.gradle.api.provider.Property;
import org.gradle.api.tasks.Input;
import org.gradle.api.tasks.TaskAction;

/**
 * Surfaces an actionable JitPack repository error when a variant's runtime classpath fails to find
 * a Lionscope SDK artifact due to a missing repository.
 *
 * <p>Bound to a lazy {@code Provider<String>} derived from {@code ResolutionResult.getRootComponent()}
 * so it never resolves during {@code clean} or unrelated tasks, stays configuration-cache compatible,
 * and leaves offline/network/server errors to Gradle's default diagnostics.
 */
public abstract class LionscopeVerifySdkRepositoryTask extends DefaultTask {

    /**
     * Error message to throw if the variant's runtime classpath missed a Lionscope SDK artifact
     * because no repository provided it, or empty string when resolved (or on non-not-found errors).
     *
     * @return error message property
     */
    @Input
    public abstract Property<String> getMissingRepositoryError();

    /**
     * Throws the missing-repository guidance if present.
     */
    @TaskAction
    public void verify() {
        String error = getMissingRepositoryError().get();
        if (!error.isEmpty()) {
            throw new GradleException(error);
        }
    }
}
