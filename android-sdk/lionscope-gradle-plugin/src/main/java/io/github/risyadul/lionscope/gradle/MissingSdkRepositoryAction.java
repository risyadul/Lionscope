package io.github.risyadul.lionscope.gradle;

import java.net.ConnectException;
import java.net.NoRouteToHostException;
import java.net.SocketTimeoutException;
import java.net.UnknownHostException;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;
import javax.net.ssl.SSLException;
import org.gradle.api.Transformer;
import org.gradle.api.artifacts.component.ComponentIdentifier;
import org.gradle.api.artifacts.component.ModuleComponentSelector;
import org.gradle.api.artifacts.result.DependencyResult;
import org.gradle.api.artifacts.result.ResolvedComponentResult;
import org.gradle.api.artifacts.result.ResolvedDependencyResult;
import org.gradle.api.artifacts.result.UnresolvedDependencyResult;

/**
 * Configuration-cache-safe transformer inspecting a variant's {@link ResolvedComponentResult} to detect
 * genuine missing-repository failures for Lionscope SDK artifacts without interfering with offline builds,
 * {@code clean}, or transient network/server errors.
 */
final class MissingSdkRepositoryAction implements Transformer<String, ResolvedComponentResult> {

    private final String pluginVersion;
    private final boolean offline;

    MissingSdkRepositoryAction(String pluginVersion, boolean offline) {
        this.pluginVersion = pluginVersion;
        this.offline = offline;
    }

    @Override
    public String transform(ResolvedComponentResult root) {
        if (offline || root == null) {
            return "";
        }
        Set<ComponentIdentifier> visited = new HashSet<>();
        return findMissingSdkError(root, visited);
    }

    private String findMissingSdkError(ResolvedComponentResult component, Set<ComponentIdentifier> visited) {
        if (!visited.add(component.getId())) {
            return "";
        }
        for (DependencyResult dep : component.getDependencies()) {
            if (dep instanceof UnresolvedDependencyResult unresolved) {
                if (unresolved.getRequested() instanceof ModuleComponentSelector selector
                        && LionscopeGradlePlugin.isLionscopeSdkArtifact(selector.getGroup(), selector.getModule())
                        && isModuleNotFoundFailure(unresolved.getFailure())) {
                    String notation = selector.getGroup() + ":" + selector.getModule() + ":" + pluginVersion;
                    Throwable failure = unresolved.getFailure();
                    String causeDetail = failure != null && failure.getMessage() != null
                            ? "\nOriginal error: " + failure.getMessage()
                            : "";
                    return "Could not resolve "
                            + notation
                            + ". The Lionscope SDK is published on JitPack, and the Lionscope Gradle plugin does not "
                            + "add repositories automatically (to stay compatible with RepositoriesMode.FAIL_ON_PROJECT_REPOS).\n"
                            + "Add the JitPack repository to `dependencyResolutionManagement.repositories` in "
                            + "settings.gradle(.kts), or to this module's `repositories` block:\n\n"
                            + "    "
                            + LionscopeGradlePlugin.JITPACK_REPOSITORY_SNIPPET
                            + "\n\nIf JitPack is already configured, check that "
                            + pluginVersion
                            + " is built on jitpack.io."
                            + causeDetail;
                }
            } else if (dep instanceof ResolvedDependencyResult resolved) {
                String nested = findMissingSdkError(resolved.getSelected(), visited);
                if (!nested.isEmpty()) {
                    return nested;
                }
            }
        }
        return "";
    }

    /**
     * Returns {@code true} only when the failure chain indicates a genuine missing-module / missing-repository
     * lookup, never for offline cache misses, timeouts, connection errors, or HTTP 4xx/5xx server errors.
     */
    static boolean isModuleNotFoundFailure(Throwable failure) {
        if (failure == null) {
            return false;
        }
        boolean sawNotFound = false;
        Throwable current = failure;
        int depth = 0;
        while (current != null && depth < 16) {
            if (current instanceof SocketTimeoutException
                    || current instanceof ConnectException
                    || current instanceof UnknownHostException
                    || current instanceof NoRouteToHostException
                    || current instanceof SSLException) {
                return false;
            }
            String className = current.getClass().getName();
            if (className.endsWith("ModuleVersionNotFoundException")) {
                sawNotFound = true;
            }
            String msg = current.getMessage();
            if (msg != null) {
                String lower = msg.toLowerCase(Locale.ROOT);
                if (lower.contains("offline mode")
                        || lower.contains("no cached version")
                        || lower.contains("read timed out")
                        || lower.contains("connect timed out")
                        || lower.contains("connection refused")
                        || lower.contains("connection reset")
                        || lower.contains("could not get")
                        || lower.contains("could not head")
                        || lower.contains("status code: 5")
                        || lower.contains("status code: 401")
                        || lower.contains("status code: 403")
                        || lower.contains("status code: 429")
                        || lower.contains("http status 5")) {
                    return false;
                }
                if (msg.contains("Could not find " + LionscopeGradlePlugin.SDK_GROUP + ":")) {
                    sawNotFound = true;
                }
            }
            current = current.getCause();
            depth++;
        }
        return sawNotFound;
    }
}
