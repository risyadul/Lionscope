package io.github.risyadul.lionscope.gradle.hooks;

import com.android.build.api.instrumentation.ClassContext;
import com.android.build.api.instrumentation.ClassData;
import io.github.risyadul.lionscope.gradle.LionscopeExtension;
import io.github.risyadul.lionscope.gradle.LionscopePackages;
import org.objectweb.asm.ClassVisitor;
import org.objectweb.asm.FieldVisitor;
import org.objectweb.asm.MethodVisitor;
import org.objectweb.asm.Opcodes;
import org.objectweb.asm.commons.AdviceAdapter;

/**
 * Callee-side semantic {@link ClassHook} for Glide 4.13+, Coil 2.x, and Coil 3.x image-loader hooks (ADR 0005,
 * issue #82).
 *
 * <ul>
 *   <li>{@code com.bumptech.glide.GlideBuilder}: entry hook on any {@code build(...) -> Glide} overload (covers
 *       both Glide 4.13's {@code build(Context)} and Glide 4.14–4.16+'s
 *       {@code build(Context, List, AppGlideModule)}) calling {@code ImageHooks.onGlideBuild(this)} before
 *       {@code defaultRequestListeners} is frozen.</li>
 *   <li>{@code com.bumptech.glide.request.SingleRequest}: monitor-free entry hooks on
 *       {@code experimentalNotifyRequestStarted(Object)} (Glide 4.13+, invoked only after the {@code COMPLETE}
 *       fast-return) and {@code cancel()} (invoked by {@code clear()} and {@code pause()}), passing
 *       {@code (this, this.target, model)} / {@code (this, this.target)} so starts and completions are paired by
 *       request/target identity rather than model FIFO. On Glide 4.11/4.12 (no
 *       {@code experimentalNotifyRequestStarted}), no start hook is injected and completions degrade safely with
 *       no spans.</li>
 *   <li>{@code coil.ImageLoader$Builder}: inside {@code build() -> ImageLoader}, wraps the
 *       {@code GETFIELD eventListenerFactory} result via {@code ImageHooks.wrapCoil2EventListenerFactory(Object)}
 *       + {@code CHECKCAST coil/EventListener$Factory}, composing with any app factory without mutating the
 *       builder or using reflection.</li>
 *   <li>{@code coil3.ImageLoader$Builder}: identical {@code GETFIELD eventListenerFactory} wrap in
 *       {@code build() -> ImageLoader} via {@code ImageHooks.wrapCoil3EventListenerFactory(Object)} +
 *       {@code CHECKCAST coil3/EventListener$Factory}.</li>
 * </ul>
 */
public final class ImageHook implements ClassHook {

    /** Stable hook identifier. */
    public static final String ID = "semantic.images";

    /** Target Glide 4.x builder class name. */
    public static final String GLIDE_BUILDER_CLASS = "com.bumptech.glide.GlideBuilder";

    /** Target Glide 4.13+ request class name for request/target-identity start and cancel tracking. */
    public static final String GLIDE_SINGLE_REQUEST_CLASS = "com.bumptech.glide.request.SingleRequest";

    /** Target Coil 2.x builder class name. */
    public static final String COIL2_BUILDER_CLASS = "coil.ImageLoader$Builder";

    /** Target Coil 3.x builder class name. */
    public static final String COIL3_BUILDER_CLASS = "coil3.ImageLoader$Builder";

    /** JVM internal name of the runtime ABI hook class. */
    public static final String HOOK_OWNER = LionscopePackages.HOOKS_INTERNAL_PREFIX + "ImageHooks";

    private static final String GLIDE_RETURN_SUFFIX = ")Lcom/bumptech/glide/Glide;";
    private static final String GLIDE_SINGLE_REQUEST_INTERNAL = "com/bumptech/glide/request/SingleRequest";
    private static final String GLIDE_TARGET_DESC = "Lcom/bumptech/glide/request/target/Target;";
    private static final String COIL2_BUILDER_INTERNAL = "coil/ImageLoader$Builder";
    private static final String COIL2_FACTORY_INTERNAL = "coil/EventListener$Factory";
    private static final String COIL2_FACTORY_DESC = "Lcoil/EventListener$Factory;";
    private static final String COIL2_BUILD_DESC = "()Lcoil/ImageLoader;";

    private static final String COIL3_BUILDER_INTERNAL = "coil3/ImageLoader$Builder";
    private static final String COIL3_FACTORY_INTERNAL = "coil3/EventListener$Factory";
    private static final String COIL3_FACTORY_DESC = "Lcoil3/EventListener$Factory;";
    private static final String COIL3_BUILD_DESC = "()Lcoil3/ImageLoader;";

    @Override
    public String id() {
        return ID;
    }

    @Override
    public boolean isDslEnabled(LionscopeExtension extension) {
        return extension.getSemantic().getImages().get();
    }

    @Override
    public boolean isEnabled(HookConfig config) {
        return config.isSemanticImages();
    }

    @Override
    public boolean matchesClass(ClassData classData, HookConfig config) {
        if (classData == null) {
            return false;
        }
        String className = classData.getClassName();
        return GLIDE_BUILDER_CLASS.equals(className)
                || GLIDE_SINGLE_REQUEST_CLASS.equals(className)
                || COIL2_BUILDER_CLASS.equals(className)
                || COIL3_BUILDER_CLASS.equals(className);
    }

    @Override
    public ClassVisitor createClassVisitor(
            int api, ClassVisitor next, ClassContext classContext, HookConfig config) {
        return new ImageBuilderClassVisitor(api, next);
    }

    static final class ImageBuilderClassVisitor extends ClassVisitor {

        private String internalName = "";
        private boolean hasGlideTargetField;

        ImageBuilderClassVisitor(int api, ClassVisitor next) {
            super(api, next);
        }

        @Override
        public void visit(
                int version,
                int access,
                String name,
                String signature,
                String superName,
                String[] interfaces) {
            this.internalName = name == null ? "" : name;
            this.hasGlideTargetField = false;
            super.visit(version, access, name, signature, superName, interfaces);
        }

        @Override
        public FieldVisitor visitField(
                int access, String name, String descriptor, String signature, Object value) {
            if (GLIDE_SINGLE_REQUEST_INTERNAL.equals(internalName)
                    && "target".equals(name)
                    && GLIDE_TARGET_DESC.equals(descriptor)
                    && (access & Opcodes.ACC_STATIC) == 0) {
                hasGlideTargetField = true;
            }
            return super.visitField(access, name, descriptor, signature, value);
        }

        @Override
        public MethodVisitor visitMethod(
                int access, String name, String descriptor, String signature, String[] exceptions) {
            MethodVisitor mv = super.visitMethod(access, name, descriptor, signature, exceptions);
            if (mv == null
                    || (access & (Opcodes.ACC_ABSTRACT | Opcodes.ACC_NATIVE | Opcodes.ACC_STATIC)) != 0) {
                return mv;
            }
            String dotName = internalName.replace('/', '.');
            if (GLIDE_BUILDER_CLASS.equals(dotName)
                    && "build".equals(name)
                    && descriptor != null
                    && descriptor.endsWith(GLIDE_RETURN_SUFFIX)) {
                return new GlideBuildEntryAdapter(api, mv, access, name, descriptor);
            }
            if (GLIDE_SINGLE_REQUEST_CLASS.equals(dotName) && hasGlideTargetField) {
                if ("experimentalNotifyRequestStarted".equals(name)
                        && "(Ljava/lang/Object;)V".equals(descriptor)) {
                    return new GlideRequestStartedAdapter(api, mv, access, name, descriptor);
                }
                if ("cancel".equals(name) && "()V".equals(descriptor)) {
                    return new GlideRequestCancelledAdapter(api, mv, access, name, descriptor);
                }
            }
            if (COIL2_BUILDER_CLASS.equals(dotName)
                    && "build".equals(name)
                    && COIL2_BUILD_DESC.equals(descriptor)) {
                return new CoilEventListenerWrapAdapter(
                        api,
                        mv,
                        COIL2_BUILDER_INTERNAL,
                        COIL2_FACTORY_DESC,
                        COIL2_FACTORY_INTERNAL,
                        "wrapCoil2EventListenerFactory");
            }
            if (COIL3_BUILDER_CLASS.equals(dotName)
                    && "build".equals(name)
                    && COIL3_BUILD_DESC.equals(descriptor)) {
                return new CoilEventListenerWrapAdapter(
                        api,
                        mv,
                        COIL3_BUILDER_INTERNAL,
                        COIL3_FACTORY_DESC,
                        COIL3_FACTORY_INTERNAL,
                        "wrapCoil3EventListenerFactory");
            }
            return mv;
        }
    }

    private static final class GlideBuildEntryAdapter extends AdviceAdapter {

        GlideBuildEntryAdapter(int api, MethodVisitor next, int access, String name, String descriptor) {
            super(api, next, access, name, descriptor);
        }

        @Override
        protected void onMethodEnter() {
            mv.visitVarInsn(ALOAD, 0);
            mv.visitMethodInsn(INVOKESTATIC, HOOK_OWNER, "onGlideBuild", "(Ljava/lang/Object;)V", false);
        }
    }

    private static final class GlideRequestStartedAdapter extends AdviceAdapter {

        GlideRequestStartedAdapter(int api, MethodVisitor next, int access, String name, String descriptor) {
            super(api, next, access, name, descriptor);
        }

        @Override
        protected void onMethodEnter() {
            mv.visitVarInsn(ALOAD, 0);
            mv.visitVarInsn(ALOAD, 0);
            mv.visitFieldInsn(GETFIELD, GLIDE_SINGLE_REQUEST_INTERNAL, "target", GLIDE_TARGET_DESC);
            mv.visitVarInsn(ALOAD, 1);
            mv.visitMethodInsn(
                    INVOKESTATIC,
                    HOOK_OWNER,
                    "onGlideRequestStarted",
                    "(Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;)V",
                    false);
        }
    }

    private static final class GlideRequestCancelledAdapter extends AdviceAdapter {

        GlideRequestCancelledAdapter(int api, MethodVisitor next, int access, String name, String descriptor) {
            super(api, next, access, name, descriptor);
        }

        @Override
        protected void onMethodEnter() {
            mv.visitVarInsn(ALOAD, 0);
            mv.visitVarInsn(ALOAD, 0);
            mv.visitFieldInsn(GETFIELD, GLIDE_SINGLE_REQUEST_INTERNAL, "target", GLIDE_TARGET_DESC);
            mv.visitMethodInsn(
                    INVOKESTATIC,
                    HOOK_OWNER,
                    "onGlideRequestCancelled",
                    "(Ljava/lang/Object;Ljava/lang/Object;)V",
                    false);
        }
    }

    private static final class CoilEventListenerWrapAdapter extends MethodVisitor {

        private final String builderInternalName;
        private final String factoryDescriptor;
        private final String factoryInternalName;
        private final String hookMethodName;

        CoilEventListenerWrapAdapter(
                int api,
                MethodVisitor next,
                String builderInternalName,
                String factoryDescriptor,
                String factoryInternalName,
                String hookMethodName) {
            super(api, next);
            this.builderInternalName = builderInternalName;
            this.factoryDescriptor = factoryDescriptor;
            this.factoryInternalName = factoryInternalName;
            this.hookMethodName = hookMethodName;
        }

        @Override
        public void visitFieldInsn(int opcode, String owner, String name, String descriptor) {
            super.visitFieldInsn(opcode, owner, name, descriptor);
            if (opcode == Opcodes.GETFIELD
                    && builderInternalName.equals(owner)
                    && "eventListenerFactory".equals(name)
                    && factoryDescriptor.equals(descriptor)) {
                super.visitMethodInsn(
                        Opcodes.INVOKESTATIC,
                        HOOK_OWNER,
                        hookMethodName,
                        "(Ljava/lang/Object;)Ljava/lang/Object;",
                        false);
                super.visitTypeInsn(Opcodes.CHECKCAST, factoryInternalName);
            }
        }
    }
}
