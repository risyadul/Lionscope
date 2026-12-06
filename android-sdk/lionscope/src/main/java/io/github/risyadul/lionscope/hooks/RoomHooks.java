package io.github.risyadul.lionscope.hooks;

import io.github.risyadul.lionscope.RoomAutoRegister;

/**
 * Runtime ABI target for the Room 2.x {@code RoomDatabase.Builder.build()} exit hook (ADR 0005, issue #80).
 *
 * <p>Keeps its public signature free of {@code androidx.room.*} types so Room remains {@code compileOnly}, and
 * contains all non-{@link VirtualMachineError} failures so profiling can never crash the host app.
 */
public final class RoomHooks {

    private RoomHooks() {}

    /** Called at the exit of {@code RoomDatabase.Builder.build()} with the built database instance. */
    public static void built(Object database) {
        if (database == null) {
            return;
        }
        try {
            RoomAutoRegister.built(database);
        } catch (VirtualMachineError e) {
            throw e;
        } catch (Throwable t) {
            try {
                RoomAutoRegister.logHookFailure(t);
            } catch (VirtualMachineError e) {
                throw e;
            } catch (Throwable ignored) {
                // Never escape into RoomDatabase.Builder.build(), even if RoomAutoRegister failed class init.
            }
        }
    }
}
