package io.github.risyadul.lionscope.gradle.hooks;

import java.util.Objects;
import org.objectweb.asm.Type;

/**
 * Immutable specification for injecting a static exit hook before every normal return of a matching method
 * or constructor.
 *
 * <p>Validates hook descriptors against the chosen {@link ExitHookMode} at construction time so signature
 * mismatches fail fast in unit tests rather than at D8 or runtime.
 */
public final class ExitHookSpec {

    private static final Type OBJECT_TYPE = Type.getObjectType("java/lang/Object");

    private final String targetMethodName;
    private final String targetMethodDescriptor;
    private final ExitHookMode mode;
    private final boolean passReceiver;
    private final String hookOwner;
    private final String hookMethodName;
    private final String hookMethodDescriptor;

    private ExitHookSpec(
            String targetMethodName,
            String targetMethodDescriptor,
            ExitHookMode mode,
            boolean passReceiver,
            String hookOwner,
            String hookMethodName,
            String hookMethodDescriptor) {
        this.targetMethodName = requireNonEmpty(targetMethodName, "targetMethodName");
        this.targetMethodDescriptor = targetMethodDescriptor;
        this.mode = Objects.requireNonNull(mode, "mode");
        this.passReceiver = passReceiver;
        this.hookOwner = requireNonEmpty(hookOwner, "hookOwner");
        this.hookMethodName = requireNonEmpty(hookMethodName, "hookMethodName");
        this.hookMethodDescriptor = requireNonEmpty(hookMethodDescriptor, "hookMethodDescriptor");
        validateHookDescriptor();
    }

    /**
     * Creates a {@link ExitHookMode#TRANSFORM_RETURN} specification that replaces a non-void method's return
     * value by calling a static hook method before every normal return.
     *
     * <p>Descriptor contract enforced at construction time to prevent runtime {@code VerifyError}s:
     * <ul>
     *   <li>The static hook's return type must exactly equal the target method's return type.</li>
     *   <li>The static hook's value parameter must either exactly equal the target method's return type, or
     *       be {@code Ljava/lang/Object;} when the target returns a reference type (object or array).</li>
     *   <li>When {@code passReceiver} is {@code true}, the first parameter must be an object type.</li>
     * </ul>
     *
     * @param targetMethodName method name to match
     * @param targetMethodDescriptor exact JVM descriptor to match (must not be void)
     * @param passReceiver if {@code true}, passes {@code this} as the first argument before the return value
     * @param hookOwner JVM internal owner of the static hook method
     * @param hookMethodName static hook method name
     * @param hookMethodDescriptor static hook JVM descriptor
     * @return validated exit hook spec
     */
    public static ExitHookSpec transformReturn(
            String targetMethodName,
            String targetMethodDescriptor,
            boolean passReceiver,
            String hookOwner,
            String hookMethodName,
            String hookMethodDescriptor) {
        requireNonEmpty(targetMethodDescriptor, "targetMethodDescriptor");
        return new ExitHookSpec(
                targetMethodName,
                targetMethodDescriptor,
                ExitHookMode.TRANSFORM_RETURN,
                passReceiver,
                hookOwner,
                hookMethodName,
                hookMethodDescriptor);
    }

    /**
     * Creates an {@link ExitHookMode#OBSERVE_RETURN} specification that observes a non-void method's return
     * value with a {@code void} static hook before every normal return without altering the returned value.
     *
     * <p>Descriptor contract enforced at construction time to prevent runtime {@code VerifyError}s:
     * <ul>
     *   <li>The static hook must return {@code V}.</li>
     *   <li>The static hook's value parameter must either exactly equal the target method's return type, or
     *       be {@code Ljava/lang/Object;} when the target returns a reference type (object or array).</li>
     *   <li>When {@code passReceiver} is {@code true}, the first parameter must be an object type.</li>
     * </ul>
     *
     * @param targetMethodName method name to match
     * @param targetMethodDescriptor exact JVM descriptor to match (must not be void)
     * @param passReceiver if {@code true}, passes {@code this} as the first argument before the return value
     * @param hookOwner JVM internal owner of the static hook method
     * @param hookMethodName static hook method name
     * @param hookMethodDescriptor static hook JVM descriptor (must return {@code V})
     * @return validated exit hook spec
     */
    public static ExitHookSpec observeReturn(
            String targetMethodName,
            String targetMethodDescriptor,
            boolean passReceiver,
            String hookOwner,
            String hookMethodName,
            String hookMethodDescriptor) {
        requireNonEmpty(targetMethodDescriptor, "targetMethodDescriptor");
        return new ExitHookSpec(
                targetMethodName,
                targetMethodDescriptor,
                ExitHookMode.OBSERVE_RETURN,
                passReceiver,
                hookOwner,
                hookMethodName,
                hookMethodDescriptor);
    }

    /**
     * Creates a {@link ExitHookMode#VOID_EXIT} specification for a {@code void} method or constructor
     * ({@code <init>}).
     *
     * @param targetMethodName method name to match (e.g. {@code <init>})
     * @param targetMethodDescriptor exact JVM descriptor to match, or {@code null} to match all void
     *     overloads with {@code targetMethodName}
     * @param passReceiver if {@code true}, passes {@code this} as the single argument to the static hook
     * @param hookOwner JVM internal owner of the static hook method
     * @param hookMethodName static hook method name
     * @param hookMethodDescriptor static hook JVM descriptor (must return {@code V})
     * @return validated exit hook spec
     */
    public static ExitHookSpec voidExit(
            String targetMethodName,
            String targetMethodDescriptor,
            boolean passReceiver,
            String hookOwner,
            String hookMethodName,
            String hookMethodDescriptor) {
        return new ExitHookSpec(
                targetMethodName,
                targetMethodDescriptor,
                ExitHookMode.VOID_EXIT,
                passReceiver,
                hookOwner,
                hookMethodName,
                hookMethodDescriptor);
    }

    /** @return target method name */
    public String getTargetMethodName() {
        return targetMethodName;
    }

    /** @return exact target method descriptor, or {@code null} for any void overload */
    public String getTargetMethodDescriptor() {
        return targetMethodDescriptor;
    }

    /** @return exit hook stack/return mode */
    public ExitHookMode getMode() {
        return mode;
    }

    /** @return whether {@code this} is passed as the first hook argument */
    public boolean isPassReceiver() {
        return passReceiver;
    }

    /** @return JVM internal owner of the static hook */
    public String getHookOwner() {
        return hookOwner;
    }

    /** @return static hook method name */
    public String getHookMethodName() {
        return hookMethodName;
    }

    /** @return static hook JVM method descriptor */
    public String getHookMethodDescriptor() {
        return hookMethodDescriptor;
    }

    /**
     * Returns {@code true} if this spec matches the given method name and descriptor.
     *
     * @param name method name
     * @param descriptor JVM method descriptor
     * @return {@code true} if matched
     */
    public boolean matchesMethod(String name, String descriptor) {
        if (!targetMethodName.equals(name)) {
            return false;
        }
        if (targetMethodDescriptor != null) {
            return targetMethodDescriptor.equals(descriptor);
        }
        return mode == ExitHookMode.VOID_EXIT && Type.getReturnType(descriptor).equals(Type.VOID_TYPE);
    }

    private void validateHookDescriptor() {
        Type[] hookArgs = Type.getArgumentTypes(hookMethodDescriptor);
        Type hookRet = Type.getReturnType(hookMethodDescriptor);

        if (mode == ExitHookMode.VOID_EXIT) {
            if (!Type.VOID_TYPE.equals(hookRet)) {
                throw new IllegalArgumentException(
                        "VOID_EXIT hook must return void, got: " + hookMethodDescriptor);
            }
            int expectedArgs = passReceiver ? 1 : 0;
            if (hookArgs.length != expectedArgs) {
                throw new IllegalArgumentException(
                        "VOID_EXIT hook expects "
                                + expectedArgs
                                + " argument(s), got: "
                                + hookMethodDescriptor);
            }
            if (passReceiver && hookArgs[0].getSort() != Type.OBJECT) {
                throw new IllegalArgumentException(
                        "VOID_EXIT receiver parameter must be an object type, got: " + hookArgs[0]);
            }
            if (targetMethodDescriptor != null
                    && !Type.VOID_TYPE.equals(Type.getReturnType(targetMethodDescriptor))) {
                throw new IllegalArgumentException(
                        "VOID_EXIT target must return void, got: " + targetMethodDescriptor);
            }
            return;
        }

        Type targetRet = Type.getReturnType(targetMethodDescriptor);
        if (Type.VOID_TYPE.equals(targetRet)) {
            throw new IllegalArgumentException(
                    mode + " requires a non-void target method, got: " + targetMethodDescriptor);
        }
        int expectedArgs = passReceiver ? 2 : 1;
        if (hookArgs.length != expectedArgs) {
            throw new IllegalArgumentException(
                    mode + " hook expects " + expectedArgs + " argument(s), got: " + hookMethodDescriptor);
        }
        if (passReceiver && hookArgs[0].getSort() != Type.OBJECT) {
            throw new IllegalArgumentException(
                    mode + " receiver parameter must be an object type, got: " + hookArgs[0]);
        }
        Type valueArg = hookArgs[expectedArgs - 1];
        if (!isCompatibleValueParameter(targetRet, valueArg)) {
            throw new IllegalArgumentException(
                    mode
                            + " hook value parameter "
                            + valueArg
                            + " is incompatible with target return type "
                            + targetRet);
        }
        if (mode == ExitHookMode.TRANSFORM_RETURN) {
            if (!targetRet.equals(hookRet)) {
                throw new IllegalArgumentException(
                        "TRANSFORM_RETURN hook return type "
                                + hookRet
                                + " must exactly match target return type "
                                + targetRet);
            }
        } else if (mode == ExitHookMode.OBSERVE_RETURN && !Type.VOID_TYPE.equals(hookRet)) {
            throw new IllegalArgumentException(
                    "OBSERVE_RETURN hook must return void, got: " + hookMethodDescriptor);
        }
    }

    /**
     * A static hook value parameter is bytecode-safe iff it matches {@code targetRet} exactly, or
     * {@code targetRet} is any reference type (object or array) and the parameter accepts
     * {@code java.lang.Object}.
     */
    private static boolean isCompatibleValueParameter(Type targetRet, Type valueArg) {
        if (targetRet.equals(valueArg)) {
            return true;
        }
        boolean targetIsRef = targetRet.getSort() == Type.OBJECT || targetRet.getSort() == Type.ARRAY;
        return targetIsRef && OBJECT_TYPE.equals(valueArg);
    }

    private static String requireNonEmpty(String value, String name) {
        if (value == null || value.isEmpty()) {
            throw new IllegalArgumentException(name + " must not be null or empty");
        }
        return value;
    }
}
