package io.github.risyadul.lionscope.gradle.hooks;

import com.android.build.api.instrumentation.ClassContext;
import com.android.build.api.instrumentation.ClassData;
import io.github.risyadul.lionscope.gradle.LibraryInfo;
import io.github.risyadul.lionscope.gradle.LionscopeExtension;
import io.github.risyadul.lionscope.gradle.LionscopePackages;
import org.objectweb.asm.ClassVisitor;

/**
 * Callee-side exit hook on {@code okhttp3.OkHttpClient.interceptors()} (ADR 0005, issue #77).
 *
 * <p>Appends Lionscope's automatic OkHttp interceptor as the last application interceptor via
 * {@code io.github.risyadul.lionscope.hooks.OkHttpHooks.interceptors(Object, List)}, gated on
 * {@code lionscope.network.okhttp} and a resolved OkHttp 4.x or newer artifact in the build-time
 * {@link io.github.risyadul.lionscope.gradle.LibraryTable} (supporting standard {@code okhttp} as well as
 * KMP {@code okhttp-android} / {@code okhttp-jvm} coordinates).
 */
public final class OkHttpInterceptorsHook implements ClassHook {

    /** Stable hook identifier. */
    public static final String ID = "okhttp.interceptors";

    /** Target OkHttp class name in dot notation. */
    public static final String TARGET_CLASS_NAME = "okhttp3.OkHttpClient";

    /** JVM internal name of the runtime ABI hook class. */
    public static final String HOOK_OWNER = LionscopePackages.HOOKS_INTERNAL_PREFIX + "OkHttpHooks";

    /** Target method name on {@code okhttp3.OkHttpClient}. */
    public static final String TARGET_METHOD_NAME = "interceptors";

    /** Target method JVM descriptor on {@code okhttp3.OkHttpClient}. */
    public static final String TARGET_METHOD_DESCRIPTOR = "()Ljava/util/List;";

    /** Static runtime hook method name. */
    public static final String HOOK_METHOD_NAME = "interceptors";

    /** Static runtime hook JVM descriptor. */
    public static final String HOOK_METHOD_DESCRIPTOR = "(Ljava/lang/Object;Ljava/util/List;)Ljava/util/List;";

    private static final String OKHTTP_GROUP = "com.squareup.okhttp3";
    private static final String OKHTTP_BASE_ARTIFACT = "okhttp";
    private static final int MIN_SUPPORTED_OKHTTP_MAJOR = 4;

    private static final ExitHookSpec INTERCEPTORS_EXIT_SPEC = ExitHookSpec.transformReturn(
            TARGET_METHOD_NAME,
            TARGET_METHOD_DESCRIPTOR,
            true,
            HOOK_OWNER,
            HOOK_METHOD_NAME,
            HOOK_METHOD_DESCRIPTOR);

    @Override
    public String id() {
        return ID;
    }

    @Override
    public boolean isDslEnabled(LionscopeExtension extension) {
        return extension.getNetwork().getOkhttp().get();
    }

    @Override
    public boolean isEnabled(HookConfig config) {
        return isSupportedOkHttpEnabled(config);
    }

    /**
     * Returns {@code true} when automatic OkHttp capture is enabled in {@code config} and the resolved
     * {@link io.github.risyadul.lionscope.gradle.LibraryTable} contains OkHttp 4.x or newer (supporting
     * standard {@code okhttp} as well as KMP {@code okhttp-android} / {@code okhttp-jvm} coordinates).
     *
     * @param config hook configuration snapshot
     * @return {@code true} if OkHttp 4+ instrumentation is active
     */
    public static boolean isSupportedOkHttpEnabled(HookConfig config) {
        if (!config.isNetworkOkhttp()) {
            return false;
        }
        LibraryInfo okhttp = config.findLibraryByBaseArtifact(OKHTTP_GROUP, OKHTTP_BASE_ARTIFACT);
        return okhttp != null && okhttp.majorVersion() >= MIN_SUPPORTED_OKHTTP_MAJOR;
    }

    @Override
    public boolean matchesClass(ClassData classData, HookConfig config) {
        return TARGET_CLASS_NAME.equals(classData.getClassName());
    }

    @Override
    public ClassVisitor createClassVisitor(
            int api, ClassVisitor next, ClassContext classContext, HookConfig config) {
        return new ExitHookClassVisitor(api, next, INTERCEPTORS_EXIT_SPEC);
    }

    /**
     * Returns the immutable {@link ExitHookSpec} applied to {@code okhttp3.OkHttpClient}.
     *
     * @return exit hook spec
     */
    public static ExitHookSpec exitHookSpec() {
        return INTERCEPTORS_EXIT_SPEC;
    }
}
