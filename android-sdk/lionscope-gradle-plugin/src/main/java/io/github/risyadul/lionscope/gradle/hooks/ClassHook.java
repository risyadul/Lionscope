package io.github.risyadul.lionscope.gradle.hooks;

import com.android.build.api.instrumentation.ClassContext;
import com.android.build.api.instrumentation.ClassData;
import org.objectweb.asm.ClassVisitor;

/**
 * A single bytecode hook participating in Lionscope's shared hook pass ({@link HookClassVisitorFactory}).
 *
 * <p>Hooks run independently of method-probe skip lists and scopes (ADR 0005). Lionscope's own SDK
 * packages are excluded centrally by {@link HookClassVisitorFactory} before any {@code ClassHook} is called.
 */
public interface ClassHook {

    /**
     * Stable identifier for this hook (e.g. {@code okhttp.interceptors}, {@code url.openConnection}).
     *
     * @return hook identifier
     */
    String id();

    /**
     * Returns {@code true} if this hook is enabled for the current build's {@link HookConfig} and resolved
     * {@link io.github.risyadul.lionscope.gradle.LibraryTable}.
     *
     * @param config hook configuration snapshot
     * @return {@code true} if the hook should run
     */
    boolean isEnabled(HookConfig config);

    /**
     * Returns {@code true} if this hook wants to inspect or rewrite {@code classData}.
     *
     * <p>Callee hooks should match only their exact target class name (e.g. {@code okhttp3.OkHttpClient});
     * call-site hooks return {@code true} for all non-excluded classes.
     *
     * @param classData AGP class metadata
     * @param config hook configuration snapshot
     * @return {@code true} if {@link #createClassVisitor} should be invoked for this class
     */
    boolean matchesClass(ClassData classData, HookConfig config);

    /**
     * Wraps {@code next} with the ASM {@link ClassVisitor} implementing this hook.
     *
     * @param api ASM API version provided by AGP's {@code InstrumentationContext}
     * @param next downstream class visitor
     * @param classContext AGP class context
     * @param config hook configuration snapshot
     * @return wrapping class visitor (or {@code next} if unchanged)
     */
    ClassVisitor createClassVisitor(int api, ClassVisitor next, ClassContext classContext, HookConfig config);
}
