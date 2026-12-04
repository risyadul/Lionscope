package io.github.risyadul.lionscope.gradle;

import org.gradle.api.Action;
import org.gradle.api.GradleException;
import org.gradle.api.artifacts.DependencyResolveDetails;
import org.gradle.api.artifacts.ModuleVersionSelector;

/**
 * Configuration-cache-safe resolution rule that fails the build whenever any direct or transitive dependency
 * requests a Lionscope SDK version other than the plugin's own version.
 */
final class SdkVersionEnforcementAction implements Action<DependencyResolveDetails> {

    private final String expectedVersion;

    SdkVersionEnforcementAction(String expectedVersion) {
        this.expectedVersion = expectedVersion;
    }

    @Override
    public void execute(DependencyResolveDetails details) {
        ModuleVersionSelector requested = details.getRequested();
        if (!LionscopeGradlePlugin.isLionscopeSdkArtifact(requested.getGroup(), requested.getName())) {
            return;
        }
        String requestedVersion = requested.getVersion();
        if (requestedVersion != null && !requestedVersion.isEmpty() && !expectedVersion.equals(requestedVersion)) {
            throw new GradleException(
                    LionscopeGradlePlugin.versionMismatchMessage(
                            requested.getGroup(), requested.getName(), requestedVersion, expectedVersion));
        }
    }
}
