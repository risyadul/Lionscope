package io.github.risyadul.lionscope.hooks;

/** Release no-op ABI stub for the Room {@code RoomDatabase.Builder.build()} exit hook. */
public final class RoomHooks {

    private RoomHooks() {}

    /** No-op in release builds. */
    public static void built(Object database) {}
}
