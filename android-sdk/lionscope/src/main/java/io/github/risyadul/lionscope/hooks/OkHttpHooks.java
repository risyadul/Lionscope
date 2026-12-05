package io.github.risyadul.lionscope.hooks;

import java.util.List;

/**
 * Runtime ABI target for the OkHttp {@code OkHttpClient.interceptors()} exit hook.
 *
 * <p>Pass-through stub in the recorder ABI; automatic interceptor injection and deduplication land in #77.
 */
public final class OkHttpHooks {

    private OkHttpHooks() {}

    /**
     * Called at the exit of {@code OkHttpClient.interceptors()} with the receiver client and its interceptor list.
     */
    public static <T> List<T> interceptors(Object client, List<T> interceptors) {
        return interceptors;
    }
}
