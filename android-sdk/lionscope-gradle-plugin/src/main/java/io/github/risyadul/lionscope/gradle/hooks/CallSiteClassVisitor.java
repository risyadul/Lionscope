package io.github.risyadul.lionscope.gradle.hooks;

import io.github.risyadul.lionscope.gradle.LionscopePackages;
import java.util.Arrays;
import java.util.Collections;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;
import org.objectweb.asm.ClassVisitor;
import org.objectweb.asm.MethodVisitor;

/**
 * Reusable {@link ClassVisitor} that rewrites call sites in every method of a class according to a list of
 * {@link CallSiteRule}s, defensively skipping Lionscope's own SDK classes and any excluded caller packages.
 */
public final class CallSiteClassVisitor extends ClassVisitor {

    private final List<CallSiteRule> rules;
    private final Set<String> excludedCallerPackages;
    private boolean skipClass;

    /**
     * Creates a call-site rewriting class visitor with no caller package exclusions (Lionscope's own SDK
     * packages are still always skipped).
     *
     * @param api ASM API version
     * @param next downstream class visitor
     * @param rules ordered rewrite rules
     */
    public CallSiteClassVisitor(int api, ClassVisitor next, CallSiteRule... rules) {
        this(api, next, Arrays.asList(rules), Collections.emptySet());
    }

    /**
     * Creates a call-site rewriting class visitor with optional caller package exclusions.
     *
     * @param api ASM API version
     * @param next downstream class visitor
     * @param rules ordered rewrite rules
     * @param excludedCallerPackages dot-separated package prefixes whose classes must not be rewritten
     */
    public CallSiteClassVisitor(
            int api, ClassVisitor next, List<CallSiteRule> rules, Set<String> excludedCallerPackages) {
        super(api, next);
        this.rules = List.copyOf(rules);
        this.excludedCallerPackages = normalizePrefixes(excludedCallerPackages);
    }

    @Override
    public void visit(
            int version,
            int access,
            String name,
            String signature,
            String superName,
            String[] interfaces) {
        this.skipClass = LionscopePackages.isOwnSdkInternalName(name) || isExcludedCaller(name);
        super.visit(version, access, name, signature, superName, interfaces);
    }

    @Override
    public MethodVisitor visitMethod(
            int access,
            String name,
            String descriptor,
            String signature,
            String[] exceptions) {
        MethodVisitor mv = super.visitMethod(access, name, descriptor, signature, exceptions);
        if (mv == null || skipClass || rules.isEmpty()) {
            return mv;
        }
        return new CallSiteMethodVisitor(api, mv, rules);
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

    private static Set<String> normalizePrefixes(Set<String> raw) {
        if (raw == null || raw.isEmpty()) {
            return Collections.emptySet();
        }
        Set<String> normalized = new LinkedHashSet<>();
        for (String entry : raw) {
            if (entry == null) {
                continue;
            }
            String trimmed = entry.trim();
            while (trimmed.endsWith(".")) {
                trimmed = trimmed.substring(0, trimmed.length() - 1);
            }
            if (!trimmed.isEmpty()) {
                normalized.add(trimmed);
            }
        }
        return Collections.unmodifiableSet(normalized);
    }
}
