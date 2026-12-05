package io.github.risyadul.lionscope.hooks;

/**
 * Runtime ABI target for the Room {@code RoomDatabase.Builder.build()} exit hook.
 *
 * <p>Pass-through stub in the recorder ABI; automatic Room database registration lands in #80.
 */
public final class RoomHooks {

    private RoomHooks() {}

    /** Called at the exit of {@code RoomDatabase.Builder.build()} with the built database instance. */
    public static void built(Object database) {}
}
