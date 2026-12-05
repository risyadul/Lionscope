package io.github.risyadul.lionscope.gradle.hooks;

import com.android.build.api.instrumentation.ClassContext;
import com.android.build.api.instrumentation.ClassData;
import io.github.risyadul.lionscope.gradle.LionscopeExtension;
import io.github.risyadul.lionscope.gradle.LionscopePackages;
import java.util.Set;
import org.objectweb.asm.ClassVisitor;
import org.objectweb.asm.MethodVisitor;
import org.objectweb.asm.Opcodes;

/**
 * Builder- and constructor-based {@link ClassHook} enforcing {@code lionscope.network.excludePackages} for
 * automatic OkHttp capture (ADR 0005, issue #78).
 *
 * <p>When {@code lionscope.network.okhttp} is enabled, OkHttp 4+ is on the classpath, and
 * {@code excludePackages} is non-empty:
 * <ul>
 *   <li>Inside classes under {@code excludePackages} only, marks clients returned by
 *       {@code OkHttpClient.Builder.build()} and constructed via {@code new OkHttpClient()} /
 *       {@code new OkHttpClient(Builder)} using {@code OkHttpHooks.markExcluded(Object)} without rewriting
 *       {@code super(...)} calls inside {@code OkHttpClient} subclasses.</li>
 *   <li>On {@code okhttp3.OkHttpClient.newBuilder()} and {@code okhttp3.OkHttpClient$Builder.build()},
 *       propagates the exclusion mark via {@code OkHttpHooks.onNewBuilder(Object, Object)} and
 *       {@code OkHttpHooks.onBuild(Object, Object)} so clients derived from an excluded client stay excluded
 *       even when {@code newBuilder().build()} runs outside the excluded package.</li>
 * </ul>
 *
 * <p>{@link #isDslEnabled(LionscopeExtension)} intentionally depends only on {@code network.okhttp} (not on
 * whether {@code excludePackages} is empty) so {@code HookParameters.getNetworkExcludePackages()} remains a
 * cache-keyed {@code @Input} and toggling exclusions invalidates AGP's ASM transform cleanly.
 */
public final class OkHttpExclusionHook implements ClassHook {

    /** Stable hook identifier. */
    public static final String ID = "okhttp.exclusion";

    /** JVM internal name of the runtime ABI hook class. */
    public static final String HOOK_OWNER = OkHttpInterceptorsHook.HOOK_OWNER;

    /** Target OkHttpClient class name in dot notation. */
    public static final String OKHTTP_CLIENT_CLASS = OkHttpInterceptorsHook.TARGET_CLASS_NAME;

    /** Target OkHttpClient.Builder class name in dot notation. */
    public static final String OKHTTP_BUILDER_CLASS = "okhttp3.OkHttpClient$Builder";

    /** JVM internal name of {@code okhttp3.OkHttpClient}. */
    public static final String OKHTTP_CLIENT_INTERNAL = "okhttp3/OkHttpClient";

    /** JVM internal name of {@code okhttp3.OkHttpClient$Builder}. */
    public static final String OKHTTP_BUILDER_INTERNAL = "okhttp3/OkHttpClient$Builder";

    /** Runtime mark method name on {@code OkHttpHooks}. */
    public static final String MARK_EXCLUDED_METHOD = "markExcluded";

    /** Runtime mark method JVM descriptor on {@code OkHttpHooks}. */
    public static final String MARK_EXCLUDED_DESCRIPTOR = "(Ljava/lang/Object;)V";

    /** Runtime {@code newBuilder()} propagation method name on {@code OkHttpHooks}. */
    public static final String ON_NEW_BUILDER_METHOD = "onNewBuilder";

    /** Runtime {@code newBuilder()} propagation method JVM descriptor on {@code OkHttpHooks}. */
    public static final String ON_NEW_BUILDER_DESCRIPTOR = "(Ljava/lang/Object;Ljava/lang/Object;)V";

    /** Runtime {@code Builder.build()} propagation method name on {@code OkHttpHooks}. */
    public static final String ON_BUILD_METHOD = "onBuild";

    /** Runtime {@code Builder.build()} propagation method JVM descriptor on {@code OkHttpHooks}. */
    public static final String ON_BUILD_DESCRIPTOR = "(Ljava/lang/Object;Ljava/lang/Object;)V";

    private static final String BUILD_METHOD_NAME = "build";
    private static final String BUILD_METHOD_DESCRIPTOR = "()Lokhttp3/OkHttpClient;";
    private static final String NEW_BUILDER_METHOD_NAME = "newBuilder";
    private static final String NEW_BUILDER_METHOD_DESCRIPTOR = "()Lokhttp3/OkHttpClient$Builder;";
    private static final String CTOR_NO_ARG_DESCRIPTOR = "()V";
    private static final String CTOR_BUILDER_DESCRIPTOR = "(Lokhttp3/OkHttpClient$Builder;)V";

    private static final ExitHookSpec NEW_BUILDER_EXIT_SPEC = ExitHookSpec.observeReturn(
            NEW_BUILDER_METHOD_NAME,
            NEW_BUILDER_METHOD_DESCRIPTOR,
            true,
            HOOK_OWNER,
            ON_NEW_BUILDER_METHOD,
            ON_NEW_BUILDER_DESCRIPTOR);

    private static final ExitHookSpec BUILDER_BUILD_EXIT_SPEC = ExitHookSpec.observeReturn(
            BUILD_METHOD_NAME,
            BUILD_METHOD_DESCRIPTOR,
            true,
            HOOK_OWNER,
            ON_BUILD_METHOD,
            ON_BUILD_DESCRIPTOR);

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
        return OkHttpInterceptorsHook.isSupportedOkHttpEnabled(config)
                && !config.getNetworkExcludePackages().isEmpty();
    }

    @Override
    public boolean matchesClass(ClassData classData, HookConfig config) {
        if (classData == null) {
            return false;
        }
        String className = classData.getClassName();
        return OKHTTP_CLIENT_CLASS.equals(className)
                || OKHTTP_BUILDER_CLASS.equals(className)
                || config.isPackageExcludedFromNetwork(className);
    }

    @Override
    public ClassVisitor createClassVisitor(
            int api, ClassVisitor next, ClassContext classContext, HookConfig config) {
        String className = classContext != null && classContext.getCurrentClassData() != null
                ? classContext.getCurrentClassData().getClassName()
                : "";
        if (OKHTTP_CLIENT_CLASS.equals(className)) {
            return new ExitHookClassVisitor(api, next, NEW_BUILDER_EXIT_SPEC);
        }
        if (OKHTTP_BUILDER_CLASS.equals(className)) {
            return new ExitHookClassVisitor(api, next, BUILDER_BUILD_EXIT_SPEC);
        }
        return new OkHttpExclusionClassVisitor(api, next, config.getNetworkExcludePackages());
    }

    /**
     * ClassVisitor inserting {@code OkHttpHooks.markExcluded(Object)} calls at OkHttp client construction and
     * build call sites inside classes matching {@code excludedPackages}.
     */
    static final class OkHttpExclusionClassVisitor extends ClassVisitor {

        private final Set<String> excludedPackages;
        private boolean instrumentClass;

        OkHttpExclusionClassVisitor(int api, ClassVisitor next, Set<String> excludedPackages) {
            super(api, next);
            this.excludedPackages = excludedPackages;
        }

        @Override
        public void visit(
                int version,
                int access,
                String name,
                String signature,
                String superName,
                String[] interfaces) {
            this.instrumentClass = name != null
                    && !LionscopePackages.isOwnSdkInternalName(name)
                    && !OKHTTP_CLIENT_INTERNAL.equals(name)
                    && !OKHTTP_BUILDER_INTERNAL.equals(name)
                    && isExcludedCaller(name);
            super.visit(version, access, name, signature, superName, interfaces);
        }

        @Override
        public MethodVisitor visitMethod(
                int access, String name, String descriptor, String signature, String[] exceptions) {
            MethodVisitor mv = super.visitMethod(access, name, descriptor, signature, exceptions);
            if (mv == null || !instrumentClass) {
                return mv;
            }
            return new OkHttpExclusionMethodVisitor(api, mv);
        }

        private boolean isExcludedCaller(String internalName) {
            if (excludedPackages.isEmpty()) {
                return false;
            }
            String dotName = internalName.replace('/', '.');
            for (String prefix : excludedPackages) {
                if (dotName.equals(prefix) || dotName.startsWith(prefix + ".")) {
                    return true;
                }
            }
            return false;
        }
    }

    /**
     * MethodVisitor that marks newly built or constructed {@code OkHttpClient} instances while leaving
     * subclass {@code super(...)} constructor invocations untouched.
     */
    private static final class OkHttpExclusionMethodVisitor extends MethodVisitor {

        private int uninitOkHttpClientDepth = 0;

        OkHttpExclusionMethodVisitor(int api, MethodVisitor next) {
            super(api, next);
        }

        @Override
        public void visitTypeInsn(int opcode, String type) {
            if (opcode == Opcodes.NEW && OKHTTP_CLIENT_INTERNAL.equals(type)) {
                uninitOkHttpClientDepth++;
            }
            super.visitTypeInsn(opcode, type);
        }

        @Override
        public void visitMethodInsn(
                int opcode, String owner, String name, String descriptor, boolean isInterface) {
            if (opcode == Opcodes.INVOKEVIRTUAL
                    && OKHTTP_BUILDER_INTERNAL.equals(owner)
                    && BUILD_METHOD_NAME.equals(name)
                    && BUILD_METHOD_DESCRIPTOR.equals(descriptor)) {
                super.visitMethodInsn(opcode, owner, name, descriptor, isInterface);
                super.visitInsn(Opcodes.DUP);
                super.visitMethodInsn(
                        Opcodes.INVOKESTATIC, HOOK_OWNER, MARK_EXCLUDED_METHOD, MARK_EXCLUDED_DESCRIPTOR, false);
                return;
            }
            if (opcode == Opcodes.INVOKESPECIAL
                    && OKHTTP_CLIENT_INTERNAL.equals(owner)
                    && "<init>".equals(name)
                    && uninitOkHttpClientDepth > 0) {
                uninitOkHttpClientDepth--;
                if (CTOR_NO_ARG_DESCRIPTOR.equals(descriptor)) {
                    // Duplicate uninitialized ref before <init>()V so both copies become initialized and
                    // markExcluded(Object) consumes the extra copy regardless of whether caller DUP'd NEW.
                    super.visitInsn(Opcodes.DUP);
                    super.visitMethodInsn(opcode, owner, name, descriptor, isInterface);
                    super.visitMethodInsn(
                            Opcodes.INVOKESTATIC, HOOK_OWNER, MARK_EXCLUDED_METHOD, MARK_EXCLUDED_DESCRIPTOR, false);
                    return;
                }
                if (CTOR_BUILDER_DESCRIPTOR.equals(descriptor)) {
                    // Stack: [..., uninit, builder] -> [..., uninit, uninit, builder] -> <init> -> [..., client] -> markExcluded.
                    super.visitInsn(Opcodes.SWAP);
                    super.visitInsn(Opcodes.DUP_X1);
                    super.visitInsn(Opcodes.SWAP);
                    super.visitMethodInsn(opcode, owner, name, descriptor, isInterface);
                    super.visitMethodInsn(
                            Opcodes.INVOKESTATIC, HOOK_OWNER, MARK_EXCLUDED_METHOD, MARK_EXCLUDED_DESCRIPTOR, false);
                    return;
                }
            }
            super.visitMethodInsn(opcode, owner, name, descriptor, isInterface);
        }
    }
}
