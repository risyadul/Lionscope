package io.github.risyadul.lionscope.hooks;

import java.util.List;

/** Release no-op ABI stub for OkHttp bytecode hooks. */
public final class OkHttpHooks {

    private OkHttpHooks() {}

    /** Returns {@code interceptors} unchanged. */
    public static <T> List<T> interceptors(Object client, List<T> interceptors) {
        return interceptors;
    }

    /** No-op stub for package-exclusion client marking. */
    public static void markExcluded(Object client) {}

    /** No-op stub for {@code OkHttpClient.newBuilder()} exclusion propagation. */
    public static void onNewBuilder(Object client, Object builder) {}

    /** No-op stub for {@code OkHttpClient.Builder.build()} exclusion propagation. */
    public static void onBuild(Object builder, Object client) {}
}
