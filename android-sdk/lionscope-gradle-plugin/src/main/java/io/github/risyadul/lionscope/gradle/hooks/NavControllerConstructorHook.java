package io.github.risyadul.lionscope.gradle.hooks;

import com.android.build.api.instrumentation.ClassContext;
import com.android.build.api.instrumentation.ClassData;
import io.github.risyadul.lionscope.gradle.LibraryInfo;
import io.github.risyadul.lionscope.gradle.LionscopeExtension;
import io.github.risyadul.lionscope.gradle.LionscopePackages;
import org.objectweb.asm.ClassVisitor;

/**
 * Callee-side constructor exit hook on {@code androidx.navigation.NavController} (ADR 0005, issue #81).
 *
 * <p>Invokes {@code io.github.risyadul.lionscope.hooks.NavHooks.created(Object)} on normal exit of every
 * non-delegating {@code NavController} constructor (covering {@code rememberNavController()},
 * {@code NavHostController}, {@code NavHostFragment}, custom {@code NavHostController} subclasses, and
 * nested {@code NavHost}s), gated on {@code lionscope.navigation.autoTrack} and a resolved
 * {@code androidx.navigation:navigation-runtime} (or KMP {@code -android}/{@code -jvm}) 2.7+ artifact in the
 * build-time {@link io.github.risyadul.lionscope.gradle.LibraryTable}.
 */
public final class NavControllerConstructorHook implements ClassHook {

    /** Stable hook identifier. */
    public static final String ID = "navigation.navController";

    /** Target Navigation class name in dot notation. */
    public static final String TARGET_CLASS_NAME = "androidx.navigation.NavController";

    /** JVM internal name of the runtime ABI hook class. */
    public static final String HOOK_OWNER = LionscopePackages.HOOKS_INTERNAL_PREFIX + "NavHooks";

    /** Target constructor method name on {@code androidx.navigation.NavController}. */
    public static final String TARGET_METHOD_NAME = "<init>";

    /** Static runtime hook method name. */
    public static final String HOOK_METHOD_NAME = "created";

    /** Static runtime hook JVM descriptor. */
    public static final String HOOK_METHOD_DESCRIPTOR = "(Ljava/lang/Object;)V";

    /** Maven group for AndroidX Navigation 2.x. */
    public static final String NAVIGATION_GROUP = "androidx.navigation";

    /** Base Maven artifact ID for Navigation runtime (also matches {@code -android} and {@code -jvm}). */
    public static final String NAVIGATION_BASE_ARTIFACT = "navigation-runtime";

    /** Supported Navigation major version (Navigation 3 uses {@code androidx.navigation3}). */
    public static final int SUPPORTED_NAVIGATION_MAJOR = 2;

    /** Minimum supported Navigation 2.x minor version (ADR 0005: Navigation 2.7+). */
    public static final int MIN_SUPPORTED_NAVIGATION_MINOR = 7;

    private static final ExitHookSpec CTOR_EXIT_SPEC = ExitHookSpec.voidExit(
            TARGET_METHOD_NAME,
            null,
            true,
            HOOK_OWNER,
            HOOK_METHOD_NAME,
            HOOK_METHOD_DESCRIPTOR);

    /**
     * Returns {@code true} if {@code library} satisfies the supported Navigation 2.7+ version gate.
     *
     * @param library resolved {@code androidx.navigation:navigation-runtime*} library info, or {@code null}
     * @return {@code true} when Navigation 2.7+ is resolved
     */
    public static boolean isSupportedVersion(LibraryInfo library) {
        return library != null
                && library.majorVersion() == SUPPORTED_NAVIGATION_MAJOR
                && library.minorVersion() >= MIN_SUPPORTED_NAVIGATION_MINOR;
    }

    @Override
    public String id() {
        return ID;
    }

    @Override
    public boolean isDslEnabled(LionscopeExtension extension) {
        return extension.getNavigation().getAutoTrack().get();
    }

    @Override
    public boolean isEnabled(HookConfig config) {
        if (!config.isNavigationAutoTrack()) {
            return false;
        }
        LibraryInfo nav = config.findLibraryByBaseArtifact(NAVIGATION_GROUP, NAVIGATION_BASE_ARTIFACT);
        return isSupportedVersion(nav);
    }

    @Override
    public boolean matchesClass(ClassData classData, HookConfig config) {
        return TARGET_CLASS_NAME.equals(classData.getClassName());
    }

    @Override
    public ClassVisitor createClassVisitor(
            int api, ClassVisitor next, ClassContext classContext, HookConfig config) {
        return new ExitHookClassVisitor(api, next, CTOR_EXIT_SPEC);
    }

    /**
     * Returns the immutable {@link ExitHookSpec} applied to {@code androidx.navigation.NavController}.
     *
     * @return exit hook spec
     */
    public static ExitHookSpec exitHookSpec() {
        return CTOR_EXIT_SPEC;
    }
}
