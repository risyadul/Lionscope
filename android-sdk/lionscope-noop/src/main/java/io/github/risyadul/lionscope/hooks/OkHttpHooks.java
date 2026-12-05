package io.github.risyadul.lionscope.hooks;

import java.util.List;

/** Release no-op ABI stub for the OkHttp {@code interceptors()} exit hook. */
public final class OkHttpHooks {

    private OkHttpHooks() {}

    /** Returns {@code interceptors} unchanged. */
    public static <T> List<T> interceptors(Object client, List<T> interceptors) {
        return interceptors;
    }
}
