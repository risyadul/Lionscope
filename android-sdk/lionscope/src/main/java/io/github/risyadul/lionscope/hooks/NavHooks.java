package io.github.risyadul.lionscope.hooks;

/**
 * Runtime ABI target for {@code androidx.navigation.NavController} constructor exit hooks.
 *
 * <p>Pass-through stub in the recorder ABI; automatic Navigation tracking lands in #81.
 */
public final class NavHooks {

    private NavHooks() {}

    /** Called at the exit of {@code NavController} constructors with the newly constructed controller. */
    public static void created(Object navController) {}
}
