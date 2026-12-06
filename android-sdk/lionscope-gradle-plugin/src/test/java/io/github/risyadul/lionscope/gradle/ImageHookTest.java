package io.github.risyadul.lionscope.gradle;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import io.github.risyadul.lionscope.gradle.hooks.HookConfig;
import io.github.risyadul.lionscope.gradle.hooks.ImageHook;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.junit.Test;
import org.objectweb.asm.Opcodes;

/**
 * Golden-bytecode, runtime-composition, and switch tests for {@link ImageHook} covering Glide 4.x (both
 * 4.11–4.13 and 4.14–4.16+ {@code build} signatures), Coil 2.x, and Coil 3.x.
 */
public class ImageHookTest {

    private static final String IMAGE_HOOKS_STUB = """
            package io.github.risyadul.lionscope.hooks;
            import java.util.ArrayList;
            import java.util.List;
            public final class ImageHooks {
                public static final List<String> LOG = new ArrayList<String>();
                public static void onGlideBuild(Object glideBuilder) {
                    LOG.add("glide:" + glideBuilder.getClass().getSimpleName());
                }
                public static void onGlideRequestStarted(Object request, Object target, Object model) {
                    LOG.add("glideStart:" + request.getClass().getSimpleName() + ":" + target + ":" + model);
                }
                public static void onGlideRequestCancelled(Object request, Object target) {
                    LOG.add("glideCancel:" + request.getClass().getSimpleName() + ":" + target);
                }
                public static Object wrapCoil2EventListenerFactory(Object existingFactory) {
                    LOG.add("coil2:" + (existingFactory == null ? "null" : existingFactory.toString()));
                    return existingFactory;
                }
                public static Object wrapCoil3EventListenerFactory(Object existingFactory) {
                    LOG.add("coil3:" + (existingFactory == null ? "null" : existingFactory.toString()));
                    return existingFactory;
                }
            }
            """;

    @Test
    public void instrumentsGlideBuilderBothBuildOverloadsMatchesGoldenAndRuns() throws Exception {
        Map<String, String> sources = new LinkedHashMap<>();
        sources.put("io/github/risyadul/lionscope/hooks/ImageHooks.java", IMAGE_HOOKS_STUB);
        sources.put("android/content/Context.java", "package android.content; public class Context {}");
        sources.put("com/bumptech/glide/Glide.java", "package com.bumptech.glide; public class Glide {}");
        sources.put(
                "com/bumptech/glide/module/AppGlideModule.java",
                "package com.bumptech.glide.module; public class AppGlideModule {}");
        sources.put(
                "com/bumptech/glide/GlideBuilder.java",
                """
                package com.bumptech.glide;
                import android.content.Context;
                import com.bumptech.glide.module.AppGlideModule;
                import java.util.List;
                public final class GlideBuilder {
                    // Glide 4.11-4.13 signature
                    Glide build(Context context) {
                        return new Glide();
                    }
                    // Glide 4.14-4.16+ signature
                    Glide build(Context context, List<?> modules, AppGlideModule appModule) {
                        return new Glide();
                    }
                    // Non-build helper must stay untouched
                    public GlideBuilder setLogLevel(int level) {
                        return this;
                    }
                }
                """);
        Map<String, byte[]> compiled = BytecodeGoldenHarness.compileJava8(sources);

        ImageHook hook = new ImageHook();
        HookConfig config = HookConfig.defaults(LibraryTable.empty());
        byte[] transformed = BytecodeGoldenHarness.transformAndVerify(
                compiled.get("com/bumptech/glide/GlideBuilder"),
                cv -> hook.createClassVisitor(Opcodes.ASM9, cv, null, config),
                compiled);

        BytecodeGoldenHarness.assertMatchesGolden("image-glide-builder-hook", transformed);

        Map<String, byte[]> runtime = new LinkedHashMap<>(compiled);
        runtime.put("com/bumptech/glide/GlideBuilder", transformed);
        ClassLoader cl = BytecodeGoldenHarness.loadInMemory(runtime);

        Class<?> builderClass = cl.loadClass("com.bumptech.glide.GlideBuilder");
        Class<?> contextClass = cl.loadClass("android.content.Context");
        Class<?> appModuleClass = cl.loadClass("com.bumptech.glide.module.AppGlideModule");
        Class<?> hooksClass = cl.loadClass("io.github.risyadul.lionscope.hooks.ImageHooks");
        Object builder = builderClass.getDeclaredConstructor().newInstance();

        var m1 = builderClass.getDeclaredMethod("build", contextClass);
        m1.setAccessible(true);
        m1.invoke(builder, new Object[] {null});

        var m2 = builderClass.getDeclaredMethod("build", contextClass, List.class, appModuleClass);
        m2.setAccessible(true);
        m2.invoke(builder, null, List.of(), null);

        @SuppressWarnings("unchecked")
        List<String> log = (List<String>) hooksClass.getField("LOG").get(null);
        assertEquals(List.of("glide:GlideBuilder", "glide:GlideBuilder"), log);
    }

    @Test
    public void instrumentsGlideSingleRequestStartAndCancelMatchesGoldenAndSkips411Shape() throws Exception {
        Map<String, String> sources = new LinkedHashMap<>();
        sources.put("io/github/risyadul/lionscope/hooks/ImageHooks.java", IMAGE_HOOKS_STUB);
        sources.put(
                "com/bumptech/glide/request/target/Target.java",
                "package com.bumptech.glide.request.target; public interface Target<R> {}");
        sources.put(
                "com/bumptech/glide/request/SingleRequest.java",
                """
                package com.bumptech.glide.request;
                import com.bumptech.glide.request.target.Target;
                public final class SingleRequest<R> {
                    private final Target<R> target;
                    public SingleRequest(Target<R> target) { this.target = target; }
                    private void experimentalNotifyRequestStarted(Object model) {}
                    private void cancel() {}
                    public void trigger(Object model) {
                        experimentalNotifyRequestStarted(model);
                        cancel();
                    }
                }
                """);
        Map<String, byte[]> compiled = BytecodeGoldenHarness.compileJava8(sources);

        ImageHook hook = new ImageHook();
        HookConfig config = HookConfig.defaults(LibraryTable.empty());
        byte[] transformed = BytecodeGoldenHarness.transformAndVerify(
                compiled.get("com/bumptech/glide/request/SingleRequest"),
                cv -> hook.createClassVisitor(Opcodes.ASM9, cv, null, config),
                compiled);

        BytecodeGoldenHarness.assertMatchesGolden("image-glide-single-request-hook", transformed);

        Map<String, byte[]> runtime = new LinkedHashMap<>(compiled);
        runtime.put("com/bumptech/glide/request/SingleRequest", transformed);
        ClassLoader cl = BytecodeGoldenHarness.loadInMemory(runtime);

        Class<?> reqClass = cl.loadClass("com.bumptech.glide.request.SingleRequest");
        Class<?> targetClass = cl.loadClass("com.bumptech.glide.request.target.Target");
        Class<?> hooksClass = cl.loadClass("io.github.risyadul.lionscope.hooks.ImageHooks");
        Object target = java.lang.reflect.Proxy.newProxyInstance(
                cl, new Class<?>[] {targetClass}, (proxy, method, args) -> "toString".equals(method.getName()) ? "T1" : null);
        Object req = reqClass.getConstructor(targetClass).newInstance(target);
        reqClass.getMethod("trigger", Object.class).invoke(req, "https://cdn.example.com/pic.png");

        @SuppressWarnings("unchecked")
        List<String> log = (List<String>) hooksClass.getField("LOG").get(null);
        assertEquals(
                List.of(
                        "glideStart:SingleRequest:T1:https://cdn.example.com/pic.png",
                        "glideCancel:SingleRequest:T1"),
                log);

        // Glide 4.11/4.12 shape (no experimentalNotifyRequestStarted): cancel() may hook safely, no start hook injected.
        Map<String, String> legacySources = new LinkedHashMap<>(sources);
        legacySources.put(
                "com/bumptech/glide/request/SingleRequest.java",
                """
                package com.bumptech.glide.request;
                import com.bumptech.glide.request.target.Target;
                public final class SingleRequest<R> {
                    private final Target<R> target;
                    public SingleRequest(Target<R> target) { this.target = target; }
                    private void cancel() {}
                }
                """);
        Map<String, byte[]> legacyCompiled = BytecodeGoldenHarness.compileJava8(legacySources);
        byte[] legacyTransformed = BytecodeGoldenHarness.transformAndVerify(
                legacyCompiled.get("com/bumptech/glide/request/SingleRequest"),
                cv -> hook.createClassVisitor(Opcodes.ASM9, cv, null, config),
                legacyCompiled);
        String legacyDump = BytecodeGoldenHarness.disassembleNormalized(legacyTransformed);
        assertFalse(
                "Glide 4.11/4.12 SingleRequest must not receive onGlideRequestStarted:\n" + legacyDump,
                legacyDump.contains("onGlideRequestStarted"));

        // Future Glide SingleRequest shape with experimentalNotifyRequestStarted() and cancel() but WITHOUT
        // a non-static `target: Target` field: ImageHook must skip both hooks so GETFIELD never throws NoSuchFieldError.
        Map<String, String> missingFieldSources = new LinkedHashMap<>(sources);
        missingFieldSources.put(
                "com/bumptech/glide/request/SingleRequest.java",
                """
                package com.bumptech.glide.request;
                import com.bumptech.glide.request.target.Target;
                public final class SingleRequest<R> {
                    private final Target<R> renamedTarget;
                    public SingleRequest(Target<R> target) { this.renamedTarget = target; }
                    public void trigger(Object model) {
                        experimentalNotifyRequestStarted(model);
                        cancel();
                    }
                    private void experimentalNotifyRequestStarted(Object model) {}
                    private void cancel() {}
                }
                """);
        Map<String, byte[]> missingFieldCompiled = BytecodeGoldenHarness.compileJava8(missingFieldSources);
        byte[] missingFieldTransformed = BytecodeGoldenHarness.transformAndVerify(
                missingFieldCompiled.get("com/bumptech/glide/request/SingleRequest"),
                cv -> hook.createClassVisitor(Opcodes.ASM9, cv, null, config),
                missingFieldCompiled);
        String missingFieldDump = BytecodeGoldenHarness.disassembleNormalized(missingFieldTransformed);
        assertFalse(
                "SingleRequest without `target` field must not receive onGlideRequestStarted:\n" + missingFieldDump,
                missingFieldDump.contains("onGlideRequestStarted"));
        assertFalse(
                "SingleRequest without `target` field must not receive onGlideRequestCancelled:\n" + missingFieldDump,
                missingFieldDump.contains("onGlideRequestCancelled"));

        Map<String, byte[]> missingFieldRuntime = new LinkedHashMap<>(missingFieldCompiled);
        missingFieldRuntime.put("com/bumptech/glide/request/SingleRequest", missingFieldTransformed);
        ClassLoader mfCl = BytecodeGoldenHarness.loadInMemory(missingFieldRuntime);
        Class<?> mfReqClass = mfCl.loadClass("com.bumptech.glide.request.SingleRequest");
        Class<?> mfTargetClass = mfCl.loadClass("com.bumptech.glide.request.target.Target");
        Class<?> mfHooksClass = mfCl.loadClass("io.github.risyadul.lionscope.hooks.ImageHooks");
        Object mfTarget = java.lang.reflect.Proxy.newProxyInstance(
                mfCl, new Class<?>[] {mfTargetClass}, (proxy, method, args) -> "T-missing");
        Object mfReq = mfReqClass.getConstructor(mfTargetClass).newInstance(mfTarget);
        // Must run without NoSuchFieldError and record zero hook calls.
        mfReqClass.getMethod("trigger", Object.class).invoke(mfReq, "https://cdn.example.com/missing.png");
        @SuppressWarnings("unchecked")
        List<String> mfLog = (List<String>) mfHooksClass.getField("LOG").get(null);
        assertTrue("Expected zero hook calls when target field is absent, got: " + mfLog, mfLog.isEmpty());
    }

    @Test
    public void instrumentsCoil2AndCoil3BuildersMatchesGoldensAndRuns() throws Exception {
        Map<String, String> sources = new LinkedHashMap<>();
        sources.put("io/github/risyadul/lionscope/hooks/ImageHooks.java", IMAGE_HOOKS_STUB);
        sources.put("coil/EventListener.java", """
                package coil;
                public interface EventListener {
                    interface Factory {
                        Factory NONE = new Factory() {
                            @Override public String toString() { return "NONE2"; }
                        };
                    }
                }
                """);
        sources.put("coil/ImageLoader.java", """
                package coil;
                public class ImageLoader {
                    public final EventListener.Factory factory;
                    public ImageLoader(EventListener.Factory factory) { this.factory = factory; }
                    public static final class Builder {
                        private EventListener.Factory eventListenerFactory;
                        public Builder eventListenerFactory(EventListener.Factory factory) {
                            this.eventListenerFactory = factory;
                            return this;
                        }
                        public final ImageLoader build() {
                            EventListener.Factory f = this.eventListenerFactory;
                            if (f == null) { f = EventListener.Factory.NONE; }
                            return new ImageLoader(f);
                        }
                    }
                }
                """);
        sources.put("coil3/EventListener.java", """
                package coil3;
                public abstract class EventListener {
                    public interface Factory {
                        Factory NONE = new Factory() {
                            @Override public String toString() { return "NONE3"; }
                        };
                    }
                }
                """);
        sources.put("coil3/ImageLoader.java", """
                package coil3;
                public class ImageLoader {
                    public final EventListener.Factory factory;
                    public ImageLoader(EventListener.Factory factory) { this.factory = factory; }
                    public static final class Builder {
                        private EventListener.Factory eventListenerFactory;
                        public Builder eventListenerFactory(EventListener.Factory factory) {
                            this.eventListenerFactory = factory;
                            return this;
                        }
                        public final ImageLoader build() {
                            EventListener.Factory f = this.eventListenerFactory;
                            if (f == null) { f = EventListener.Factory.NONE; }
                            return new ImageLoader(f);
                        }
                    }
                }
                """);
        Map<String, byte[]> compiled = BytecodeGoldenHarness.compileJava8(sources);

        ImageHook hook = new ImageHook();
        HookConfig config = HookConfig.defaults(LibraryTable.empty());

        byte[] transformedCoil2 = BytecodeGoldenHarness.transformAndVerify(
                compiled.get("coil/ImageLoader$Builder"),
                cv -> hook.createClassVisitor(Opcodes.ASM9, cv, null, config),
                compiled);
        byte[] transformedCoil3 = BytecodeGoldenHarness.transformAndVerify(
                compiled.get("coil3/ImageLoader$Builder"),
                cv -> hook.createClassVisitor(Opcodes.ASM9, cv, null, config),
                compiled);

        BytecodeGoldenHarness.assertMatchesGolden("image-coil2-builder-hook", transformedCoil2);
        BytecodeGoldenHarness.assertMatchesGolden("image-coil3-builder-hook", transformedCoil3);

        Map<String, byte[]> runtime = new LinkedHashMap<>(compiled);
        runtime.put("coil/ImageLoader$Builder", transformedCoil2);
        runtime.put("coil3/ImageLoader$Builder", transformedCoil3);
        ClassLoader cl = BytecodeGoldenHarness.loadInMemory(runtime);

        Class<?> coil2BuilderClass = cl.loadClass("coil.ImageLoader$Builder");
        Class<?> coil3BuilderClass = cl.loadClass("coil3.ImageLoader$Builder");
        Class<?> hooksClass = cl.loadClass("io.github.risyadul.lionscope.hooks.ImageHooks");

        Object c2b = coil2BuilderClass.getDeclaredConstructor().newInstance();
        coil2BuilderClass.getMethod("build").invoke(c2b);

        Object c3b = coil3BuilderClass.getDeclaredConstructor().newInstance();
        coil3BuilderClass.getMethod("build").invoke(c3b);

        @SuppressWarnings("unchecked")
        List<String> log = (List<String>) hooksClass.getField("LOG").get(null);
        assertEquals(List.of("coil2:null", "coil3:null"), log);
    }

    @Test
    public void respectsSemanticImagesSwitch() {
        ImageHook hook = new ImageHook();
        HookConfig disabled = new HookConfig(
                true, true, true, true, true, Set.of(), Set.of(), true, true, true, true, false, LibraryTable.empty());
        assertFalse(hook.isEnabled(disabled));
        assertTrue(hook.isEnabled(HookConfig.defaults(LibraryTable.empty())));
    }
}
