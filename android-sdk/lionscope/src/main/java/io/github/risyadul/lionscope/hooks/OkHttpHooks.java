package io.github.risyadul.lionscope.hooks;

import io.github.risyadul.lionscope.ExcludedOkHttpClients;
import io.github.risyadul.lionscope.NetworkCapture;
import io.github.risyadul.lionscope.OkHttpAutoCapture;
import java.util.List;

/**
 * Runtime ABI target for OkHttp bytecode hooks ({@code OkHttpClient.interceptors()} exit hook and
 * {@code excludePackages} builder/constructor marking, ADR 0005, issues #77 and #78).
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

    /**
     * Marks an {@code OkHttpClient} built or constructed inside a {@code lionscope.network.excludePackages}
     * package so {@link #interceptors(Object, List)} leaves it unhooked.
     */
    public static void markExcluded(Object client) {
        if (client == null) {
            return;
        }
        try {
            ExcludedOkHttpClients.markExcluded(client);
        } catch (VirtualMachineError e) {
            throw e;
        } catch (Throwable t) {
            NetworkCapture.logHookFailure("okhttp-exclude", t);
        }
    }

    /**
     * Propagates package exclusion from an excluded {@code OkHttpClient} to the {@code OkHttpClient.Builder}
     * returned by {@code newBuilder()}.
     */
    public static void onNewBuilder(Object client, Object builder) {
        if (client == null || builder == null) {
            return;
        }
        try {
            ExcludedOkHttpClients.onNewBuilder(client, builder);
        } catch (VirtualMachineError e) {
            throw e;
        } catch (Throwable t) {
            NetworkCapture.logHookFailure("okhttp-exclude", t);
        }
    }

    /**
     * Propagates package exclusion from an excluded {@code OkHttpClient.Builder} to the {@code OkHttpClient}
     * returned by {@code Builder.build()}.
     */
    public static void onBuild(Object builder, Object client) {
        if (builder == null || client == null) {
            return;
        }
        try {
            ExcludedOkHttpClients.onBuild(builder, client);
        } catch (VirtualMachineError e) {
            throw e;
        } catch (Throwable t) {
            NetworkCapture.logHookFailure("okhttp-exclude", t);
        }
    }
}
