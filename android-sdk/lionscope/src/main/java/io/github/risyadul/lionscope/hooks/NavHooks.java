package io.github.risyadul.lionscope.hooks;

import android.util.Log;
import io.github.risyadul.lionscope.LionscopeRuntime;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Runtime ABI target for {@code androidx.navigation.NavController} constructor exit hooks (ADR 0005, issue #81).
 *
 * <p>Keeps its public signature free of {@code androidx.navigation.*} types so Navigation remains
 * {@code compileOnly}, never touches {@code navController} on the calling thread (the hook runs at the exit of
 * {@code NavController.<init>} before subclass constructors such as {@code NavHostController} finish), and
 * contains all non-{@link VirtualMachineError} failures so profiling can never crash the host app.
 */
public final class NavHooks {

    interface Dispatch {
        void accept(Object navController);
    }

    private static final String LOG_TAG = "Lionscope";
    private static final AtomicBoolean FAILURE_LOGGED = new AtomicBoolean(false);
    private static final Dispatch DEFAULT_DISPATCH = LionscopeRuntime::trackNavigation;
    private static volatile Dispatch dispatch = DEFAULT_DISPATCH;

    private NavHooks() {}

    /** Package-private test seam for verifying failure containment without touching [LionscopeRuntime]. */
    static void setDispatchForTesting(Dispatch override) {
        dispatch = override != null ? override : DEFAULT_DISPATCH;
        FAILURE_LOGGED.set(false);
    }

    /** Called at the exit of {@code NavController} constructors with the newly constructed controller. */
    public static void created(Object navController) {
        if (navController == null) {
            return;
        }
        try {
            dispatch.accept(navController);
        } catch (VirtualMachineError e) {
            throw e;
        } catch (Throwable t) {
            if (FAILURE_LOGGED.compareAndSet(false, true)) {
                try {
                    Log.w(LOG_TAG, "Lionscope navigation hook failed: " + t);
                } catch (Throwable ignored) {
                    // Logging itself failed (e.g. unmocked android.util.Log on JVM); stay silent.
                }
            }
        }
    }
}
