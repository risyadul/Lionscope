package io.github.risyadul.lionscope.gradle;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import com.android.build.api.instrumentation.ClassContext;
import com.android.build.api.instrumentation.ClassData;
import com.android.build.api.instrumentation.InstrumentationContext;
import io.github.risyadul.lionscope.gradle.hooks.CallSiteClassVisitor;
import io.github.risyadul.lionscope.gradle.hooks.CallSiteRule;
import io.github.risyadul.lionscope.gradle.hooks.ClassHook;
import io.github.risyadul.lionscope.gradle.hooks.HookClassVisitorFactory;
import io.github.risyadul.lionscope.gradle.hooks.HookConfig;
import io.github.risyadul.lionscope.gradle.hooks.HookParameters;
import io.github.risyadul.lionscope.gradle.hooks.HookRegistry;
import java.io.File;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.gradle.api.Project;
import org.gradle.api.provider.Property;
import org.gradle.testfixtures.ProjectBuilder;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;
import org.objectweb.asm.ClassVisitor;
import org.objectweb.asm.Opcodes;

/**
 * Unit tests for {@link HookClassVisitorFactory} and {@link LionscopePackages}.
 */
public class HookClassVisitorFactoryTest {

    @Rule
    public TemporaryFolder tmp = new TemporaryFolder();

    @Test
    public void isInstrumentableAlwaysExcludesLionscopeOwnPackagesButAllowsSampleApp() throws Exception {
        Path libsFile = tmp.newFile("libraries.json").toPath();
        LibraryTable.empty().writeJson(libsFile);

        ClassHook catchAllHook = new ClassHook() {
            @Override
            public String id() {
                return "test.catchAll";
            }

            @Override
            public boolean isEnabled(HookConfig config) {
                return true;
            }

            @Override
            public boolean matchesClass(ClassData classData, HookConfig config) {
                return true;
            }

            @Override
            public ClassVisitor createClassVisitor(
                    int api, ClassVisitor next, ClassContext classContext, HookConfig config) {
                return next;
            }
        };

        TestHookFactory factory = newFactory(libsFile.toFile(), HookRegistry.of(catchAllHook));

        // Lionscope's own SDK classes must NEVER be instrumentable.
        assertFalse(factory.isInstrumentable(classData("io.github.risyadul.lionscope.Lionscope")));
        assertFalse(factory.isInstrumentable(classData("io.github.risyadul.lionscope.LionscopeRuntime")));
        assertFalse(factory.isInstrumentable(classData("io.github.risyadul.lionscope.LionscopeInitializer")));
        assertFalse(factory.isInstrumentable(classData("io.github.risyadul.lionscope.probe.Probe")));
        assertFalse(factory.isInstrumentable(classData("io.github.risyadul.lionscope.hooks.UrlHooks")));
        assertFalse(factory.isInstrumentable(classData("io.github.risyadul.lionscope.internal.LionscopeBuildInfo")));
        assertFalse(factory.isInstrumentable(classData("io.github.risyadul.lionscope.internal.LionscopeLibraries")));
        assertFalse(factory.isInstrumentable(classData("io.github.risyadul.lionscope.gradle.LionscopeGradlePlugin")));

        // App classes — including the sample app in io.github.risyadul.lionscope.sample — MUST be instrumentable.
        assertTrue(factory.isInstrumentable(classData("io.github.risyadul.lionscope.sample.MainActivity")));
        assertTrue(factory.isInstrumentable(classData("com.example.app.HomeActivity")));
        assertTrue(factory.isInstrumentable(classData("okhttp3.OkHttpClient")));
    }

    @Test
    public void emptyRegistryLeavesAllClassesUninstrumented() throws Exception {
        Path libsFile = tmp.newFile("libraries-empty.json").toPath();
        LibraryTable.empty().writeJson(libsFile);

        TestHookFactory factory = newFactory(libsFile.toFile(), HookRegistry.of());
        assertFalse(factory.isInstrumentable(classData("com.example.app.MainActivity")));
        assertFalse(factory.isInstrumentable(classData("okhttp3.OkHttpClient")));
    }

    @Test
    public void defaultRegistryIncludesOkHttpAndUrlConnectionHooksAndRespectsGatesExclusionsAndSwitches()
            throws Exception {
        Path emptyLibsFile = tmp.newFile("libraries-default-empty.json").toPath();
        LibraryTable.empty().writeJson(emptyLibsFile);

        // UrlConnectionHook + InflateHook instrument app/library classes while skipping SDK classes.
        TestHookFactory defaultNoOkHttp = newFactory(emptyLibsFile.toFile(), HookRegistry.defaultRegistry());
        assertTrue(defaultNoOkHttp.isInstrumentable(classData("com.example.app.MainActivity")));
        assertTrue(defaultNoOkHttp.isInstrumentable(classData("kotlin.io.TextStreamsKt")));
        assertFalse(defaultNoOkHttp.isInstrumentable(classData("io.github.risyadul.lionscope.hooks.UrlHooks")));
        assertFalse(defaultNoOkHttp.isInstrumentable(classData("io.github.risyadul.lionscope.hooks.SqliteHooks")));
        assertFalse(defaultNoOkHttp.isInstrumentable(classData("io.github.risyadul.lionscope.hooks.InflateHooks")));
        assertFalse(defaultNoOkHttp.isInstrumentable(classData("io.github.risyadul.lionscope.hooks.ImageHooks")));
        assertTrue(defaultNoOkHttp.isInstrumentable(classData("androidx.sqlite.db.framework.FrameworkSQLiteDatabase")));
        assertTrue(defaultNoOkHttp.isInstrumentable(classData("androidx.sqlite.db.framework.FrameworkSQLiteStatement")));
        assertTrue(defaultNoOkHttp.isInstrumentable(classData("com.bumptech.glide.GlideBuilder")));
        assertTrue(defaultNoOkHttp.isInstrumentable(classData("com.bumptech.glide.request.SingleRequest")));
        assertTrue(defaultNoOkHttp.isInstrumentable(classData("coil.ImageLoader$Builder")));
        assertTrue(defaultNoOkHttp.isInstrumentable(classData("coil3.ImageLoader$Builder")));

        // With semanticInflate off, UrlConnectionHook still skips APM packages and respects excludePackages.
        defaultNoOkHttp.getParameters().get().getSemanticInflate().set(false);
        assertFalse(defaultNoOkHttp.isInstrumentable(
                classData("com.google.firebase.perf.network.FirebasePerfUrlConnection")));
        assertFalse(defaultNoOkHttp.isInstrumentable(
                classData("com.newrelic.agent.android.instrumentation.URLConnectionInstrumentation")));

        // Excluded package is skipped by UrlConnectionHook (dot boundary respected).
        defaultNoOkHttp.getParameters().get().getNetworkExcludePackages().set(Set.of("com.example.analytics"));
        assertFalse(defaultNoOkHttp.isInstrumentable(classData("com.example.analytics.Tracker")));
        assertTrue(defaultNoOkHttp.isInstrumentable(classData("com.example.analytics2.Other")));

        // Turning httpUrlConnection + navigation + storage + all semantic hooks off with no OkHttp leaves all classes uninstrumented.
        defaultNoOkHttp.getParameters().get().getNetworkHttpUrlConnection().set(false);
        defaultNoOkHttp.getParameters().get().getNavigationAutoTrack().set(false);
        defaultNoOkHttp.getParameters().get().getStorageAutoRegister().set(false);
        defaultNoOkHttp.getParameters().get().getSemanticSqlite().set(false);
        defaultNoOkHttp.getParameters().get().getSemanticImages().set(false);
        assertFalse(defaultNoOkHttp.isInstrumentable(classData("com.example.app.MainActivity")));
        assertFalse(defaultNoOkHttp.isInstrumentable(classData("okhttp3.OkHttpClient")));
        assertFalse(defaultNoOkHttp.isInstrumentable(classData("androidx.sqlite.db.framework.FrameworkSQLiteDatabase")));
        assertFalse(defaultNoOkHttp.isInstrumentable(classData("com.bumptech.glide.GlideBuilder")));
        assertFalse(defaultNoOkHttp.isInstrumentable(classData("com.bumptech.glide.request.SingleRequest")));

        // With OkHttp 4+ on classpath and other call-site hooks off, OkHttpInterceptorsHook instruments ONLY OkHttpClient.
        Path okhttp4LibsFile = tmp.newFile("libraries-okhttp4.json").toPath();
        new LibraryTable(
                        Map.of(
                                "com.squareup.okhttp3:okhttp",
                                new LibraryInfo("com.squareup.okhttp3", "okhttp", "4.12.0")),
                        Map.of("okhttp3", "com.squareup.okhttp3:okhttp"))
                .writeJson(okhttp4LibsFile);
        TestHookFactory defaultOkHttp4 = newFactory(okhttp4LibsFile.toFile(), HookRegistry.defaultRegistry());
        defaultOkHttp4.getParameters().get().getNetworkHttpUrlConnection().set(false);
        defaultOkHttp4.getParameters().get().getSemanticInflate().set(false);
        assertTrue(defaultOkHttp4.isInstrumentable(classData("okhttp3.OkHttpClient")));
        assertFalse(defaultOkHttp4.isInstrumentable(classData("okhttp3.OkHttpClient$Builder")));
        assertFalse(defaultOkHttp4.isInstrumentable(classData("androidx.navigation.NavController")));
        assertFalse(defaultOkHttp4.isInstrumentable(classData("com.example.app.MainActivity")));
        assertFalse(defaultOkHttp4.isInstrumentable(classData("io.github.risyadul.lionscope.Lionscope")));

        // Enabling excludePackages activates OkHttpExclusionHook on OkHttpClient, OkHttpClient$Builder,
        // and excluded packages ONLY (respecting dot boundaries and never touching Lionscope's own SDK).
        defaultOkHttp4.getParameters().get().getNetworkExcludePackages().set(Set.of("com.example.analytics"));
        assertTrue(defaultOkHttp4.isInstrumentable(classData("okhttp3.OkHttpClient")));
        assertTrue(defaultOkHttp4.isInstrumentable(classData("okhttp3.OkHttpClient$Builder")));
        assertTrue(defaultOkHttp4.isInstrumentable(classData("com.example.analytics.Tracker")));
        assertFalse(defaultOkHttp4.isInstrumentable(classData("com.example.analytics2.Other")));
        assertFalse(defaultOkHttp4.isInstrumentable(classData("com.example.app.MainActivity")));
        assertFalse(defaultOkHttp4.isInstrumentable(classData("io.github.risyadul.lionscope.Lionscope")));

        // With Navigation 2.7+ on classpath and call-site hooks off, NavControllerConstructorHook
        // instruments ONLY androidx.navigation.NavController.
        Path nav27LibsFile = tmp.newFile("libraries-nav27.json").toPath();
        new LibraryTable(
                        Map.of(
                                "androidx.navigation:navigation-runtime",
                                new LibraryInfo("androidx.navigation", "navigation-runtime", "2.7.7")),
                        Map.of("androidx.navigation", "androidx.navigation:navigation-runtime"))
                .writeJson(nav27LibsFile);
        TestHookFactory defaultNav27 = newFactory(nav27LibsFile.toFile(), HookRegistry.defaultRegistry());
        defaultNav27.getParameters().get().getNetworkHttpUrlConnection().set(false);
        defaultNav27.getParameters().get().getSemanticInflate().set(false);
        assertTrue(defaultNav27.isInstrumentable(classData("androidx.navigation.NavController")));
        assertFalse(defaultNav27.isInstrumentable(classData("androidx.navigation.NavHostController")));
        assertFalse(defaultNav27.isInstrumentable(classData("okhttp3.OkHttpClient")));

        // With Navigation 2.6.x on classpath and call-site hooks off, NavController stays uninstrumented.
        Path nav26LibsFile = tmp.newFile("libraries-nav26.json").toPath();
        new LibraryTable(
                        Map.of(
                                "androidx.navigation:navigation-runtime",
                                new LibraryInfo("androidx.navigation", "navigation-runtime", "2.6.0")),
                        Map.of("androidx.navigation", "androidx.navigation:navigation-runtime"))
                .writeJson(nav26LibsFile);
        TestHookFactory defaultNav26 = newFactory(nav26LibsFile.toFile(), HookRegistry.defaultRegistry());
        defaultNav26.getParameters().get().getNetworkHttpUrlConnection().set(false);
        defaultNav26.getParameters().get().getSemanticInflate().set(false);
        assertFalse(defaultNav26.isInstrumentable(classData("androidx.navigation.NavController")));
    }

    @Test
    public void createClassVisitorChainsEnabledHooksAndProtectsOwnSdkClasses() throws Exception {
        Path libsFile = tmp.newFile("libraries.json").toPath();
        LibraryTable table = new LibraryTable(
                Map.of("com.squareup.okhttp3:okhttp", new LibraryInfo("com.squareup.okhttp3", "okhttp", "4.12.0")),
                Map.of("okhttp3", "com.squareup.okhttp3:okhttp"));
        table.writeJson(libsFile);

        String baseSource = """
                package fixture;
                public class NetApi {
                    public String ping() { return "raw"; }
                }
                """;
        String hooksSource = """
                package fixture;
                public final class NetHooks {
                    public static String ping(NetApi api) { return "hooked"; }
                }
                """;
        String sampleSource = """
                package io.github.risyadul.lionscope.sample;
                import fixture.NetApi;
                public class SampleCaller {
                    public String call(NetApi api) { return api.ping(); }
                }
                """;
        String ownSource = """
                package io.github.risyadul.lionscope;
                import fixture.NetApi;
                public class OwnCaller {
                    public String call(NetApi api) { return api.ping(); }
                }
                """;

        Map<String, byte[]> compiled = BytecodeGoldenHarness.compileJava8(Map.of(
                "fixture/NetApi.java", baseSource,
                "fixture/NetHooks.java", hooksSource,
                "io/github/risyadul/lionscope/sample/SampleCaller.java", sampleSource,
                "io/github/risyadul/lionscope/OwnCaller.java", ownSource));

        CallSiteRule rule = CallSiteRule.virtualCall(
                "fixture/NetApi",
                "ping",
                "()Ljava/lang/String;",
                "fixture/NetHooks",
                "ping",
                "(Lfixture/NetApi;)Ljava/lang/String;");

        ClassHook versionGatedHook = new ClassHook() {
            @Override
            public String id() {
                return "test.net";
            }

            @Override
            public boolean isEnabled(HookConfig config) {
                LibraryInfo okhttp = config.findLibrary("com.squareup.okhttp3:okhttp");
                return config.isNetworkOkhttp() && okhttp != null && okhttp.majorVersion() >= 4;
            }

            @Override
            public boolean matchesClass(ClassData classData, HookConfig config) {
                return true;
            }

            @Override
            public ClassVisitor createClassVisitor(
                    int api, ClassVisitor next, ClassContext classContext, HookConfig config) {
                return new CallSiteClassVisitor(api, next, rule);
            }
        };

        TestHookFactory factory = newFactory(libsFile.toFile(), HookRegistry.of(versionGatedHook));

        // Sample class gets rewritten.
        byte[] sampleTransformed = BytecodeGoldenHarness.transformAndVerify(
                compiled.get("io/github/risyadul/lionscope/sample/SampleCaller"),
                cv -> factory.createClassVisitor(classContext("io.github.risyadul.lionscope.sample.SampleCaller"), cv),
                compiled);
        String sampleDisasm = BytecodeGoldenHarness.disassembleNormalized(sampleTransformed);
        assertTrue(sampleDisasm.contains("INVOKESTATIC fixture/NetHooks.ping"));

        // Lionscope's own class stays untouched even if createClassVisitor is called directly.
        byte[] ownOrig = compiled.get("io/github/risyadul/lionscope/OwnCaller");
        byte[] ownOut = BytecodeGoldenHarness.transformAndVerify(
                ownOrig,
                cv -> factory.createClassVisitor(classContext("io.github.risyadul.lionscope.OwnCaller"), cv),
                compiled);
        assertEquals(
                BytecodeGoldenHarness.disassembleNormalized(ownOrig),
                BytecodeGoldenHarness.disassembleNormalized(ownOut));
    }

    @Test
    public void freshFactoryInstanceReadsUpdatedLibrariesFileEvenWithSameLengthAndMtime() throws Exception {
        Path libsFile = tmp.newFile("libraries-same-len.json").toPath();
        LibraryTable okhttp3 = new LibraryTable(
                Map.of("com.squareup.okhttp3:okhttp", new LibraryInfo("com.squareup.okhttp3", "okhttp", "3.14.0")),
                Map.of("okhttp3", "com.squareup.okhttp3:okhttp"));
        okhttp3.writeJson(libsFile);
        long pinnedMtime = libsFile.toFile().lastModified();

        ClassHook okhttp4Hook = new ClassHook() {
            @Override
            public String id() {
                return "test.okhttp4";
            }

            @Override
            public boolean isEnabled(HookConfig config) {
                LibraryInfo info = config.findLibraryByBaseArtifact("com.squareup.okhttp3", "okhttp");
                return info != null && info.majorVersion() >= 4;
            }

            @Override
            public boolean matchesClass(ClassData classData, HookConfig config) {
                return "okhttp3.OkHttpClient".equals(classData.getClassName());
            }

            @Override
            public ClassVisitor createClassVisitor(
                    int api, ClassVisitor next, ClassContext classContext, HookConfig config) {
                return next;
            }
        };

        TestHookFactory first = newFactory(libsFile.toFile(), HookRegistry.of(okhttp4Hook));
        assertFalse(first.isInstrumentable(classData("okhttp3.OkHttpClient")));

        // Rewrite with the EXACT same byte length and pin the EXACT same mtime.
        LibraryTable okhttp4 = new LibraryTable(
                Map.of("com.squareup.okhttp3:okhttp", new LibraryInfo("com.squareup.okhttp3", "okhttp", "4.14.0")),
                Map.of("okhttp3", "com.squareup.okhttp3:okhttp"));
        okhttp4.writeJson(libsFile);
        libsFile.toFile().setLastModified(pinnedMtime);

        TestHookFactory second = newFactory(libsFile.toFile(), HookRegistry.of(okhttp4Hook));
        assertTrue(second.isInstrumentable(classData("okhttp3.OkHttpClient")));
    }

    private static TestHookFactory newFactory(File libsFile, HookRegistry registry) {
        Project project = ProjectBuilder.builder().build();
        HookParameters params = project.getObjects().newInstance(HookParameters.class);
        params.getNetworkOkhttp().set(true);
        params.getNetworkHttpUrlConnection().set(true);
        params.getUrlOpenConnection().set(true);
        params.getUrlOpenConnectionProxy().set(true);
        params.getUrlOpenStream().set(true);
        params.getNetworkExcludePackages().set(Set.of());
        params.getNetworkExcludeHosts().set(Set.of());
        params.getStorageAutoRegister().set(true);
        params.getNavigationAutoTrack().set(true);
        params.getSemanticSqlite().set(true);
        params.getSemanticInflate().set(true);
        params.getSemanticImages().set(true);
        params.getLibrariesFile().set(libsFile);

        Property<HookParameters> paramsProp = project.getObjects().property(HookParameters.class);
        paramsProp.set(params);

        Property<Integer> apiProp = project.getObjects().property(Integer.class);
        apiProp.set(Opcodes.ASM9);
        InstrumentationContext ctx = () -> apiProp;
        return new TestHookFactory(paramsProp, ctx, registry);
    }

    private static ClassData classData(String dotName) {
        return new ClassData() {
            @Override
            public String getClassName() {
                return dotName;
            }

            @Override
            public List<String> getClassAnnotations() {
                return List.of();
            }

            @Override
            public List<String> getInterfaces() {
                return List.of();
            }

            @Override
            public List<String> getSuperClasses() {
                return List.of("java.lang.Object");
            }
        };
    }

    private static ClassContext classContext(String dotName) {
        ClassData data = classData(dotName);
        return new ClassContext() {
            @Override
            public ClassData getCurrentClassData() {
                return data;
            }

            @Override
            public ClassData loadClassData(String className) {
                return classData(className);
            }
        };
    }

    private static final class TestHookFactory extends HookClassVisitorFactory {
        private final Property<HookParameters> parameters;
        private final InstrumentationContext instrumentationContext;
        private final HookRegistry registry;

        TestHookFactory(
                Property<HookParameters> parameters,
                InstrumentationContext instrumentationContext,
                HookRegistry registry) {
            this.parameters = parameters;
            this.instrumentationContext = instrumentationContext;
            this.registry = registry;
        }

        @Override
        protected HookRegistry hookRegistry() {
            return registry;
        }

        @Override
        public Property<HookParameters> getParameters() {
            return parameters;
        }

        @Override
        public InstrumentationContext getInstrumentationContext() {
            return instrumentationContext;
        }
    }
}
