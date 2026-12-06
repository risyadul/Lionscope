package io.github.risyadul.lionscope.gradle.hooks;

import java.util.Arrays;
import java.util.Collections;
import java.util.List;

/**
 * Ordered registry of {@link ClassHook}s executed by {@link HookClassVisitorFactory}.
 *
 * <p>Concrete feature hooks (OkHttp, HttpURLConnection, Room, Navigation, and semantic hooks) register here
 * without duplicating AGP factory wiring or package-exclusion guards.
 */
public final class HookRegistry {

    private static final HookRegistry DEFAULT = new HookRegistry(List.of(
            new OkHttpInterceptorsHook(),
            new OkHttpExclusionHook(),
            new UrlConnectionHook(),
            new NavControllerConstructorHook(),
            new RoomBuildHook(),
            new SqliteHook(),
            new InflateHook(),
            new ImageHook()));

    private final List<ClassHook> hooks;

    private HookRegistry(List<ClassHook> hooks) {
        this.hooks = Collections.unmodifiableList(hooks);
    }

    /**
     * Returns the default production hook registry used by {@link HookClassVisitorFactory}.
     *
     * @return default registry
     */
    public static HookRegistry defaultRegistry() {
        return DEFAULT;
    }

    /**
     * Creates a registry with the given ordered hooks (primarily for unit tests and hook PRs).
     *
     * @param hooks ordered hooks
     * @return immutable hook registry
     */
    public static HookRegistry of(ClassHook... hooks) {
        return new HookRegistry(Arrays.asList(hooks));
    }

    /**
     * Creates a registry with the given ordered hooks.
     *
     * @param hooks ordered hooks
     * @return immutable hook registry
     */
    public static HookRegistry of(List<ClassHook> hooks) {
        return new HookRegistry(List.copyOf(hooks));
    }

    /**
     * Returns the registered hooks in execution order.
     *
     * @return unmodifiable list of hooks
     */
    public List<ClassHook> getHooks() {
        return hooks;
    }
}
