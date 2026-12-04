package io.github.risyadul.lionscope.gradle.compat;

/**
 * Extension point for later hook PRs (#77 OkHttp, #78 HttpURLConnection, #82 Semantic hooks, #84 Probe scopes)
 * to attach bytecode, build-report, or dedupe assertions to compatibility matrix rows without modifying harness
 * plumbing.
 */
@FunctionalInterface
public interface CompatHookCheck {

    /**
     * Verifies a hook-specific invariant against the built compatibility scenario.
     *
     * @param result build output, DEX inspector, and recorded AGP visitor order
     */
    void verify(CompatBuildResult result) throws Exception;
}
