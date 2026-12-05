package io.github.risyadul.lionscope.gradle.hooks;

import com.android.build.api.instrumentation.ClassContext;
import com.android.build.api.instrumentation.ClassData;
import io.github.risyadul.lionscope.gradle.KnownApmWrappers;
import io.github.risyadul.lionscope.gradle.LionscopeExtension;
import io.github.risyadul.lionscope.gradle.LionscopePackages;
import io.github.risyadul.lionscope.gradle.NetworkOptions;
import java.util.ArrayList;
import java.util.List;
import java.util.Set;
import org.objectweb.asm.AnnotationVisitor;
import org.objectweb.asm.ClassVisitor;
import org.objectweb.asm.Handle;
import org.objectweb.asm.Label;
import org.objectweb.asm.MethodVisitor;
import org.objectweb.asm.Opcodes;
import org.objectweb.asm.TypePath;

/**
 * Call-site {@link ClassHook} rewriting {@code java.net.URL.openConnection()}, {@code openConnection(Proxy)},
 * and {@code openStream()} into static calls on {@code io.github.risyadul.lionscope.hooks.UrlHooks} (ADR 0005).
 *
 * <p>Runs across every non-excluded class (including {@code kotlin.io}, regardless of method-probe scope), skips
 * Lionscope's own SDK classes, {@code lionscope.network.excludePackages}, and known APM SDK packages, and
 * guards against double-wrapping when another bytecode plugin (such as Firebase Performance) already ran ahead
 * of Lionscope and inserted a post-call {@code instrument(...)} wrapper after {@code URL.openConnection}.
 */
public final class UrlConnectionHook implements ClassHook {

    /** Stable hook identifier. */
    public static final String ID = "network.httpUrlConnection";

    /** JVM internal name of the SDK hook class. */
    public static final String HOOK_OWNER = LionscopePackages.HOOKS_INTERNAL_PREFIX + "UrlHooks";

    /** Rule rewriting {@code URL.openConnection()} to {@code UrlHooks.openConnection(URL)}. */
    public static final CallSiteRule OPEN_CONNECTION_RULE = CallSiteRule.virtualCall(
            "java/net/URL",
            "openConnection",
            "()Ljava/net/URLConnection;",
            HOOK_OWNER,
            "openConnection",
            "(Ljava/net/URL;)Ljava/net/URLConnection;");

    /** Rule rewriting {@code URL.openConnection(Proxy)} to {@code UrlHooks.openConnection(URL, Proxy)}. */
    public static final CallSiteRule OPEN_CONNECTION_PROXY_RULE = CallSiteRule.virtualCall(
            "java/net/URL",
            "openConnection",
            "(Ljava/net/Proxy;)Ljava/net/URLConnection;",
            HOOK_OWNER,
            "openConnection",
            "(Ljava/net/URL;Ljava/net/Proxy;)Ljava/net/URLConnection;");

    /** Rule rewriting {@code URL.openStream()} to {@code UrlHooks.openStream(URL)}. */
    public static final CallSiteRule OPEN_STREAM_RULE = CallSiteRule.virtualCall(
            "java/net/URL",
            "openStream",
            "()Ljava/io/InputStream;",
            HOOK_OWNER,
            "openStream",
            "(Ljava/net/URL;)Ljava/io/InputStream;");

    @Override
    public String id() {
        return ID;
    }

    @Override
    public boolean isDslEnabled(LionscopeExtension extension) {
        NetworkOptions network = extension.getNetwork();
        return network.getHttpUrlConnection().get()
                && (network.getUrlOpenConnection().get()
                        || network.getUrlOpenConnectionProxy().get()
                        || network.getUrlOpenStream().get());
    }

    @Override
    public boolean isEnabled(HookConfig config) {
        return config.isUrlOpenConnection()
                || config.isUrlOpenConnectionProxy()
                || config.isUrlOpenStream();
    }

    @Override
    public boolean matchesClass(ClassData classData, HookConfig config) {
        if (classData == null) {
            return false;
        }
        String className = classData.getClassName();
        return !config.isPackageExcludedFromNetwork(className)
                && !KnownApmWrappers.isOwnApmPackage(className);
    }

    @Override
    public ClassVisitor createClassVisitor(
            int api, ClassVisitor next, ClassContext classContext, HookConfig config) {
        List<CallSiteRule> rules = activeRules(config);
        if (rules.isEmpty()) {
            return next;
        }
        return new UrlConnectionClassVisitor(api, next, rules, config.getNetworkExcludePackages());
    }

    /**
     * Returns the ordered active call-site rules for {@code config}.
     *
     * @param config hook configuration snapshot
     * @return active call-site rewrite rules
     */
    public static List<CallSiteRule> activeRules(HookConfig config) {
        List<CallSiteRule> rules = new ArrayList<>(3);
        if (config.isUrlOpenConnection()) {
            rules.add(OPEN_CONNECTION_RULE);
        }
        if (config.isUrlOpenConnectionProxy()) {
            rules.add(OPEN_CONNECTION_PROXY_RULE);
        }
        if (config.isUrlOpenStream()) {
            rules.add(OPEN_STREAM_RULE);
        }
        return rules;
    }

    /**
     * ClassVisitor applying {@link UrlConnectionHook} rules with defensive package exclusions and 1-instruction
     * APM post-wrapper lookahead.
     */
    static final class UrlConnectionClassVisitor extends ClassVisitor {

        private final List<CallSiteRule> rules;
        private final Set<String> excludedCallerPackages;
        private String ownerInternalName = "";
        private boolean skipClass;

        UrlConnectionClassVisitor(
                int api, ClassVisitor next, List<CallSiteRule> rules, Set<String> excludedCallerPackages) {
            super(api, next);
            this.rules = List.copyOf(rules);
            this.excludedCallerPackages = excludedCallerPackages;
        }

        @Override
        public void visit(
                int version,
                int access,
                String name,
                String signature,
                String superName,
                String[] interfaces) {
            this.ownerInternalName = name == null ? "" : name;
            this.skipClass = LionscopePackages.isOwnSdkInternalName(name)
                    || KnownApmWrappers.isOwnApmPackage(name)
                    || isExcludedCaller(name);
            super.visit(version, access, name, signature, superName, interfaces);
        }

        @Override
        public MethodVisitor visitMethod(
                int access, String name, String descriptor, String signature, String[] exceptions) {
            MethodVisitor mv = super.visitMethod(access, name, descriptor, signature, exceptions);
            if (mv == null || skipClass || rules.isEmpty()) {
                return mv;
            }
            return new UrlConnectionMethodVisitor(api, mv, ownerInternalName, rules);
        }

        private boolean isExcludedCaller(String internalName) {
            if (internalName == null || excludedCallerPackages.isEmpty()) {
                return false;
            }
            String dotName = internalName.replace('/', '.');
            for (String prefix : excludedCallerPackages) {
                if (dotName.equals(prefix) || dotName.startsWith(prefix + ".")) {
                    return true;
                }
            }
            return false;
        }
    }

    /**
     * Streaming MethodVisitor that rewrites matching {@code URL} call sites while buffering a matched
     * {@code URL.openConnection} call for 1 instruction so an immediately following known APM wrapper (e.g.
     * {@code FirebasePerfUrlConnection.instrument(Object)}) leaves the original call untouched and avoids
     * double-wrapping.
     */
    private static final class UrlConnectionMethodVisitor extends MethodVisitor {

        private final String currentClassInternalName;
        private final List<CallSiteRule> rules;

        private CallSiteRule pendingRule;
        private int pendingOpcode;
        private String pendingOwner;
        private String pendingName;
        private String pendingDescriptor;
        private boolean pendingIsInterface;
        private List<Runnable> deferredMetadata;

        UrlConnectionMethodVisitor(
                int api, MethodVisitor next, String currentClassInternalName, List<CallSiteRule> rules) {
            super(api, next);
            this.currentClassInternalName = currentClassInternalName;
            this.rules = rules;
        }

        @Override
        public void visitMethodInsn(
                int opcode, String owner, String name, String descriptor, boolean isInterface) {
            if (pendingRule != null) {
                if (opcode == Opcodes.INVOKESTATIC
                        && KnownApmWrappers.match(currentClassInternalName, owner, name) != null) {
                    // Another APM bytecode plugin already wrapped this URL.openConnection() result: keep the
                    // original instruction so we never double-wrap, and let lionscopeReport report the miss.
                    flushPending(/* rewrite= */ false);
                    super.visitMethodInsn(opcode, owner, name, descriptor, isInterface);
                    return;
                }
                flushPending(/* rewrite= */ true);
            }

            for (CallSiteRule rule : rules) {
                if (rule.matches(opcode, owner, name, descriptor)) {
                    if ("openConnection".equals(name)) {
                        pendingRule = rule;
                        pendingOpcode = opcode;
                        pendingOwner = owner;
                        pendingName = name;
                        pendingDescriptor = descriptor;
                        pendingIsInterface = isInterface;
                        return;
                    }
                    super.visitMethodInsn(
                            Opcodes.INVOKESTATIC,
                            rule.getHookOwner(),
                            rule.getHookName(),
                            rule.getHookDescriptor(),
                            false);
                    return;
                }
            }
            super.visitMethodInsn(opcode, owner, name, descriptor, isInterface);
        }

        @Override
        public void visitLabel(Label label) {
            if (pendingRule != null) {
                defer(() -> super.visitLabel(label));
                return;
            }
            super.visitLabel(label);
        }

        @Override
        public void visitLineNumber(int line, Label start) {
            if (pendingRule != null) {
                defer(() -> super.visitLineNumber(line, start));
                return;
            }
            super.visitLineNumber(line, start);
        }

        @Override
        public void visitFrame(int type, int numLocal, Object[] local, int numStack, Object[] stack) {
            if (pendingRule != null) {
                Object[] localCopy = local == null ? null : local.clone();
                Object[] stackCopy = stack == null ? null : stack.clone();
                defer(() -> super.visitFrame(type, numLocal, localCopy, numStack, stackCopy));
                return;
            }
            super.visitFrame(type, numLocal, local, numStack, stack);
        }

        @Override
        public void visitInsn(int opcode) {
            flushPending(true);
            super.visitInsn(opcode);
        }

        @Override
        public void visitIntInsn(int opcode, int operand) {
            flushPending(true);
            super.visitIntInsn(opcode, operand);
        }

        @Override
        public void visitVarInsn(int opcode, int varIndex) {
            flushPending(true);
            super.visitVarInsn(opcode, varIndex);
        }

        @Override
        public void visitTypeInsn(int opcode, String type) {
            flushPending(true);
            super.visitTypeInsn(opcode, type);
        }

        @Override
        public void visitFieldInsn(int opcode, String owner, String name, String descriptor) {
            flushPending(true);
            super.visitFieldInsn(opcode, owner, name, descriptor);
        }

        @Override
        public void visitInvokeDynamicInsn(
                String name, String descriptor, Handle bootstrapMethodHandle, Object... bootstrapMethodArguments) {
            flushPending(true);
            super.visitInvokeDynamicInsn(name, descriptor, bootstrapMethodHandle, bootstrapMethodArguments);
        }

        @Override
        public void visitJumpInsn(int opcode, Label label) {
            flushPending(true);
            super.visitJumpInsn(opcode, label);
        }

        @Override
        public void visitLdcInsn(Object value) {
            flushPending(true);
            super.visitLdcInsn(value);
        }

        @Override
        public void visitIincInsn(int varIndex, int increment) {
            flushPending(true);
            super.visitIincInsn(varIndex, increment);
        }

        @Override
        public void visitTableSwitchInsn(int min, int max, Label dflt, Label... labels) {
            flushPending(true);
            super.visitTableSwitchInsn(min, max, dflt, labels);
        }

        @Override
        public void visitLookupSwitchInsn(Label dflt, int[] keys, Label[] labels) {
            flushPending(true);
            super.visitLookupSwitchInsn(dflt, keys, labels);
        }

        @Override
        public void visitMultiANewArrayInsn(String descriptor, int numDimensions) {
            flushPending(true);
            super.visitMultiANewArrayInsn(descriptor, numDimensions);
        }

        @Override
        public AnnotationVisitor visitInsnAnnotation(
                int typeRef, TypePath typePath, String descriptor, boolean visible) {
            flushPending(true);
            return super.visitInsnAnnotation(typeRef, typePath, descriptor, visible);
        }

        @Override
        public void visitTryCatchBlock(Label start, Label end, Label handler, String type) {
            flushPending(true);
            super.visitTryCatchBlock(start, end, handler, type);
        }

        @Override
        public void visitMaxs(int maxStack, int maxLocals) {
            flushPending(true);
            super.visitMaxs(maxStack, maxLocals);
        }

        @Override
        public void visitEnd() {
            flushPending(true);
            super.visitEnd();
        }

        private void defer(Runnable event) {
            if (deferredMetadata == null) {
                deferredMetadata = new ArrayList<>(4);
            }
            deferredMetadata.add(event);
        }

        private void flushPending(boolean rewrite) {
            CallSiteRule rule = pendingRule;
            if (rule == null) {
                return;
            }
            pendingRule = null;
            if (rewrite) {
                super.visitMethodInsn(
                        Opcodes.INVOKESTATIC,
                        rule.getHookOwner(),
                        rule.getHookName(),
                        rule.getHookDescriptor(),
                        false);
            } else {
                super.visitMethodInsn(
                        pendingOpcode, pendingOwner, pendingName, pendingDescriptor, pendingIsInterface);
            }
            if (deferredMetadata != null) {
                List<Runnable> events = deferredMetadata;
                deferredMetadata = null;
                for (Runnable event : events) {
                    event.run();
                }
            }
        }
    }
}
