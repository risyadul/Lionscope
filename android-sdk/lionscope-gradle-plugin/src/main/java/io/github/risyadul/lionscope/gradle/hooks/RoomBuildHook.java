package io.github.risyadul.lionscope.gradle.hooks;

import com.android.build.api.instrumentation.ClassContext;
import com.android.build.api.instrumentation.ClassData;
import io.github.risyadul.lionscope.gradle.LionscopeExtension;
import io.github.risyadul.lionscope.gradle.LionscopePackages;
import org.objectweb.asm.ClassVisitor;

/**
 * Callee-side exit hook on Room 2.x's {@code androidx.room.RoomDatabase.Builder.build()} (ADR 0005, issue #80).
 *
 * <p>Observes the built {@code RoomDatabase} instance via
 * {@code io.github.risyadul.lionscope.hooks.RoomHooks.built(Object)} without altering the return value,
 * gated on {@code lionscope.storage.autoRegister}. Room 3 ({@code androidx.room3}) uses a distinct package
 * and is intentionally left unhooked in v1 (reported by {@link io.github.risyadul.lionscope.gradle.InstrumentationReportAnalyzer}).
 */
public final class RoomBuildHook implements ClassHook {

    /** Stable hook identifier. */
    public static final String ID = "room.builder.build";

    /** Target Room 2.x builder class name in dot notation. */
    public static final String TARGET_CLASS_NAME = "androidx.room.RoomDatabase$Builder";

    /** JVM internal name of the runtime ABI hook class. */
    public static final String HOOK_OWNER = LionscopePackages.HOOKS_INTERNAL_PREFIX + "RoomHooks";

    /** Target method name on {@code androidx.room.RoomDatabase$Builder}. */
    public static final String TARGET_METHOD_NAME = "build";

    /** Target method JVM descriptor on {@code androidx.room.RoomDatabase$Builder} (erased return type {@code T extends RoomDatabase}). */
    public static final String TARGET_METHOD_DESCRIPTOR = "()Landroidx/room/RoomDatabase;";

    /** Static runtime hook method name. */
    public static final String HOOK_METHOD_NAME = "built";

    /** Static runtime hook JVM descriptor. */
    public static final String HOOK_METHOD_DESCRIPTOR = "(Ljava/lang/Object;)V";

    private static final ExitHookSpec BUILD_EXIT_SPEC = ExitHookSpec.observeReturn(
            TARGET_METHOD_NAME,
            TARGET_METHOD_DESCRIPTOR,
            false,
            HOOK_OWNER,
            HOOK_METHOD_NAME,
            HOOK_METHOD_DESCRIPTOR);

    @Override
    public String id() {
        return ID;
    }

    @Override
    public boolean isDslEnabled(LionscopeExtension extension) {
        return extension.getStorage().getAutoRegister().get();
    }

    @Override
    public boolean isEnabled(HookConfig config) {
        return config.isStorageAutoRegister();
    }

    @Override
    public boolean matchesClass(ClassData classData, HookConfig config) {
        return TARGET_CLASS_NAME.equals(classData.getClassName());
    }

    @Override
    public ClassVisitor createClassVisitor(
            int api, ClassVisitor next, ClassContext classContext, HookConfig config) {
        return new ExitHookClassVisitor(api, next, BUILD_EXIT_SPEC);
    }

    /**
     * Returns the immutable {@link ExitHookSpec} applied to {@code androidx.room.RoomDatabase$Builder}.
     *
     * @return exit hook spec
     */
    public static ExitHookSpec exitHookSpec() {
        return BUILD_EXIT_SPEC;
    }
}
