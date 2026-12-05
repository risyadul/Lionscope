package io.github.risyadul.lionscope.hooks;

import io.github.risyadul.lionscope.NetworkCapture;
import io.github.risyadul.lionscope.OkHttpAutoCapture;
import java.util.List;

/**
 * Runtime ABI target for the OkHttp {@code OkHttpClient.interceptors()} exit hook (ADR 0005, issue #77).
 *
 * <p>Keeps its public signature free of {@code okhttp3.*} types so OkHttp remains {@code compileOnly}, and
 * contains all non-{@link VirtualMachineError} failures so profiling can never crash the host app.
 */
public final class OkHttpHooks {

    private OkHttpHooks() {}

    /**
     * Called at the exit of {@code OkHttpClient.interceptors()} with the receiver client and its interceptor list.
     */
    public static <T> List<T> interceptors(Object client, List<T> interceptors) {
        if (client == null || interceptors == null) {
            return interceptors;
        }
        try {
            return OkHttpAutoCapture.interceptors(client, interceptors);
        } catch (VirtualMachineError e) {
            throw e;
        } catch (Throwable t) {
            NetworkCapture.logHookFailure("okhttp-hook", t);
            return interceptors;
        }
    }
}
