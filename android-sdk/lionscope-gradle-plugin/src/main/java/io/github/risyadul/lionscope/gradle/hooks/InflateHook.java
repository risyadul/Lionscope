package io.github.risyadul.lionscope.gradle.hooks;

import com.android.build.api.instrumentation.ClassContext;
import com.android.build.api.instrumentation.ClassData;
import io.github.risyadul.lionscope.gradle.LionscopeExtension;
import io.github.risyadul.lionscope.gradle.LionscopePackages;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.function.Predicate;
import org.objectweb.asm.ClassVisitor;

/**
 * Call-site semantic {@link ClassHook} rewriting {@code LayoutInflater.inflate(...)} and
 * {@code Activity.setContentView(...)} calls into static calls on
 * {@code io.github.risyadul.lionscope.hooks.InflateHooks} (ADR 0005, issue #82).
 *
 * <p>Uses {@link ClassContext} supertype resolution to rewrite {@code INVOKEVIRTUAL} call sites invoked on
 * subclasses of {@code android.app.Activity} (such as {@code MainActivity.setContentView(int)}) and subclasses
 * of {@code android.view.LayoutInflater}, while leaving unrelated classes (such as {@code Dialog.setContentView})
 * and {@code INVOKESPECIAL} ({@code super.inflate}/{@code super.setContentView}) untouched.
 */
public final class InflateHook implements ClassHook {

    /** Stable hook identifier. */
    public static final String ID = "semantic.inflate";

    /** JVM internal name of the runtime ABI hook class. */
    public static final String HOOK_OWNER = LionscopePackages.HOOKS_INTERNAL_PREFIX + "InflateHooks";

    private static final String LAYOUT_INFLATER_INTERNAL = "android/view/LayoutInflater";
    private static final String LAYOUT_INFLATER_DOT = "android.view.LayoutInflater";
    private static final String ACTIVITY_INTERNAL = "android/app/Activity";
    private static final String ACTIVITY_DOT = "android.app.Activity";

    @Override
    public String id() {
        return ID;
    }

    @Override
    public boolean isDslEnabled(LionscopeExtension extension) {
        return extension.getSemantic().getInflate().get();
    }

    @Override
    public boolean isEnabled(HookConfig config) {
        return config.isSemanticInflate();
    }

    @Override
    public boolean matchesClass(ClassData classData, HookConfig config) {
        return classData != null;
    }

    @Override
    public ClassVisitor createClassVisitor(
            int api, ClassVisitor next, ClassContext classContext, HookConfig config) {
        List<CallSiteRule> rules = buildRules(classContext);
        return new CallSiteClassVisitor(api, next, rules, java.util.Collections.emptySet());
    }

    /**
     * Builds the ordered call-site rewrite rules bound to {@code classContext} for subtype matching.
     *
     * @param classContext AGP class context (may be {@code null} in standalone unit tests for exact owner match)
     * @return immutable list of call-site rules
     */
    public static List<CallSiteRule> buildRules(ClassContext classContext) {
        Predicate<String> isLayoutInflater =
                new SubtypeOwnerMatcher(LAYOUT_INFLATER_INTERNAL, LAYOUT_INFLATER_DOT, classContext);
        Predicate<String> isActivity =
                new SubtypeOwnerMatcher(ACTIVITY_INTERNAL, ACTIVITY_DOT, classContext);

        return List.of(
                CallSiteRule.virtualCallMatchingOwner(
                        isLayoutInflater,
                        LAYOUT_INFLATER_INTERNAL,
                        "inflate",
                        "(ILandroid/view/ViewGroup;)Landroid/view/View;",
                        HOOK_OWNER,
                        "inflate",
                        "(Landroid/view/LayoutInflater;ILandroid/view/ViewGroup;)Landroid/view/View;"),
                CallSiteRule.virtualCallMatchingOwner(
                        isLayoutInflater,
                        LAYOUT_INFLATER_INTERNAL,
                        "inflate",
                        "(ILandroid/view/ViewGroup;Z)Landroid/view/View;",
                        HOOK_OWNER,
                        "inflate",
                        "(Landroid/view/LayoutInflater;ILandroid/view/ViewGroup;Z)Landroid/view/View;"),
                CallSiteRule.virtualCallMatchingOwner(
                        isLayoutInflater,
                        LAYOUT_INFLATER_INTERNAL,
                        "inflate",
                        "(Lorg/xmlpull/v1/XmlPullParser;Landroid/view/ViewGroup;)Landroid/view/View;",
                        HOOK_OWNER,
                        "inflate",
                        "(Landroid/view/LayoutInflater;Lorg/xmlpull/v1/XmlPullParser;Landroid/view/ViewGroup;)Landroid/view/View;"),
                CallSiteRule.virtualCallMatchingOwner(
                        isLayoutInflater,
                        LAYOUT_INFLATER_INTERNAL,
                        "inflate",
                        "(Lorg/xmlpull/v1/XmlPullParser;Landroid/view/ViewGroup;Z)Landroid/view/View;",
                        HOOK_OWNER,
                        "inflate",
                        "(Landroid/view/LayoutInflater;Lorg/xmlpull/v1/XmlPullParser;Landroid/view/ViewGroup;Z)Landroid/view/View;"),
                CallSiteRule.virtualCallMatchingOwner(
                        isActivity,
                        ACTIVITY_INTERNAL,
                        "setContentView",
                        "(I)V",
                        HOOK_OWNER,
                        "setContentView",
                        "(Landroid/app/Activity;I)V"),
                CallSiteRule.virtualCallMatchingOwner(
                        isActivity,
                        ACTIVITY_INTERNAL,
                        "setContentView",
                        "(Landroid/view/View;)V",
                        HOOK_OWNER,
                        "setContentView",
                        "(Landroid/app/Activity;Landroid/view/View;)V"),
                CallSiteRule.virtualCallMatchingOwner(
                        isActivity,
                        ACTIVITY_INTERNAL,
                        "setContentView",
                        "(Landroid/view/View;Landroid/view/ViewGroup$LayoutParams;)V",
                        HOOK_OWNER,
                        "setContentView",
                        "(Landroid/app/Activity;Landroid/view/View;Landroid/view/ViewGroup$LayoutParams;)V"));
    }

    private static final class SubtypeOwnerMatcher implements Predicate<String> {

        private final String targetInternalName;
        private final String targetDotName;
        private final ClassContext classContext;
        private final Map<String, Boolean> cache = new HashMap<>(4);

        SubtypeOwnerMatcher(String targetInternalName, String targetDotName, ClassContext classContext) {
            this.targetInternalName = targetInternalName;
            this.targetDotName = targetDotName;
            this.classContext = classContext;
        }

        @Override
        public boolean test(String ownerInternalName) {
            if (ownerInternalName == null || ownerInternalName.isEmpty()) {
                return false;
            }
            if (targetInternalName.equals(ownerInternalName)) {
                return true;
            }
            if (classContext == null
                    || ownerInternalName.startsWith("java/")
                    || ownerInternalName.startsWith("javax/")
                    || ownerInternalName.startsWith("kotlin/")
                    || ownerInternalName.startsWith("org/xmlpull/")) {
                return false;
            }
            Boolean cached = cache.get(ownerInternalName);
            if (cached != null) {
                return cached;
            }
            boolean matched = resolveSubtype(ownerInternalName);
            cache.put(ownerInternalName, matched);
            return matched;
        }

        private boolean resolveSubtype(String ownerInternalName) {
            String ownerDot = ownerInternalName.replace('/', '.');
            ClassData current = classContext.getCurrentClassData();
            if (current != null && ownerDot.equals(current.getClassName())) {
                return hasSuperClass(current, targetDotName);
            }
            ClassData loaded = classContext.loadClassData(ownerDot);
            return loaded != null && hasSuperClass(loaded, targetDotName);
        }

        private static boolean hasSuperClass(ClassData data, String targetDotName) {
            List<String> supers = data.getSuperClasses();
            return supers != null && supers.contains(targetDotName);
        }
    }
}
