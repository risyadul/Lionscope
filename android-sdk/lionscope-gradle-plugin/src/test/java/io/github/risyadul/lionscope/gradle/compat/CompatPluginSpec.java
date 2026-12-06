package io.github.risyadul.lionscope.gradle.compat;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Declarative registry of the six third-party bytecode/compiler plugin rows required by ADR 0005.
 *
 * <p>Every plugin is configured with strictly non-routable dummy config values and disabled upload/network tasks.
 * Later hook PRs (#77 OkHttp, #78 HttpURLConnection, #82 Semantic hooks, #84 Probe scopes) can add hook checks
 * per plugin row via {@link #hookChecks()} without modifying harness plumbing.
 */
public enum CompatPluginSpec {

    FIREBASE_PERF("firebase-perf", "Firebase Performance Monitoring") {
        @Override
        public Map<String, String> rootPlugins(CompatVersions v) {
            Map<String, String> map = new LinkedHashMap<>();
            map.put("com.google.gms.google-services", v.googleServices());
            map.put("com.google.firebase.firebase-perf", v.firebasePerfPlugin());
            return map;
        }

        @Override
        public List<String> appPluginIds() {
            return List.of("com.google.gms.google-services", "com.google.firebase.firebase-perf");
        }

        @Override
        public String dependenciesBlock(CompatVersions v) {
            return """
                    implementation(platform("com.google.firebase:firebase-bom:%s"))
                    implementation("com.google.firebase:firebase-perf")
                    """.formatted(v.firebaseBom());
        }

        @Override
        public String manifestApplicationElements() {
            return """
                    <meta-data
                        android:name="firebase_performance_collection_deactivated"
                        android:value="true" />
                    """;
        }

        @Override
        public void writeExtraFiles(Path appDir) throws IOException {
            Files.writeString(appDir.resolve("google-services.json"), DUMMY_GOOGLE_SERVICES_JSON, StandardCharsets.UTF_8);
        }

        @Override
        public boolean expectsAsmVisitor() {
            return true;
        }

        @Override
        public String expectedVisitorClassSubstring() {
            return "firebase.perf";
        }

        @Override
        public void verifyThirdPartyTransform(CompatBuildResult result, boolean combinedWithOthers) {
            boolean hasVisitor = result.registeredAsmVisitors().stream()
                    .anyMatch(v -> v.toLowerCase(java.util.Locale.ROOT).contains("firebase"));
            if (!hasVisitor) {
                throw new AssertionError(
                        "Expected Firebase Performance AsmClassVisitorFactory in AGP visitorsList, got: "
                                + result.registeredAsmVisitors());
            }
            if (!combinedWithOthers) {
                boolean rewroteNetwork = result.dex()
                        .anyClassMatchingInvokesPrefix(
                                "com.example.testapp.", "com.google.firebase.perf.network.");
                if (!rewroteNetwork) {
                    throw new AssertionError(
                            "Expected Firebase Performance to rewrite URL/OkHttp calls in com.example.testapp.*, invocations were: "
                                    + result.dex().invocationsFrom("com.example.testapp.CompatNetworkFixtures"));
                }
            }
        }
        @Override
        public List<CompatHookCheck> hookChecks() {
            return List.of(CompatPluginSpec::verifyOkHttpHookInDexAndReport, result -> {
                var fixtureInvocations = result.dex().invocationsFrom("com.example.testapp.CompatNetworkFixtures");
                var urlHooksInvocations = result.dex().invocationsFrom("io.github.risyadul.lionscope.hooks.UrlHooks");
                boolean fixtureCallsLionscopeUrl = fixtureInvocations.contains(
                                "io.github.risyadul.lionscope.hooks.UrlHooks.openConnection")
                        || fixtureInvocations.contains("io.github.risyadul.lionscope.hooks.UrlHooks.openStream");
                boolean fixtureCallsFirebaseUrlInstrument = fixtureInvocations.contains(
                        "com.google.firebase.perf.network.FirebasePerfUrlConnection.instrument");
                boolean fixtureCallsFirebaseOpenStream = fixtureInvocations.contains(
                        "com.google.firebase.perf.network.FirebasePerfUrlConnection.openStream");

                if (result.scenario().applyOrder() == ApplyOrder.LIONSCOPE_FIRST) {
                    if (!fixtureInvocations.contains("io.github.risyadul.lionscope.hooks.UrlHooks.openConnection")
                            || !fixtureInvocations.contains("io.github.risyadul.lionscope.hooks.UrlHooks.openStream")) {
                        throw new AssertionError(
                                "Expected Lionscope UrlHooks calls in CompatNetworkFixtures under lionscope-first, got: "
                                        + fixtureInvocations);
                    }
                    if (fixtureCallsFirebaseUrlInstrument || fixtureCallsFirebaseOpenStream) {
                        throw new AssertionError(
                                "Expected no FirebasePerfUrlConnection double-wrap in CompatNetworkFixtures under lionscope-first, got: "
                                        + fixtureInvocations);
                    }
                    if (!urlHooksInvocations.contains(
                            "com.google.firebase.perf.network.FirebasePerfUrlConnection.instrument")) {
                        throw new AssertionError(
                                "Expected Firebase Performance to instrument UrlHooks.openConnection once under lionscope-first, got: "
                                        + urlHooksInvocations);
                    }
                } else {
                    if (!fixtureCallsFirebaseUrlInstrument || !fixtureCallsFirebaseOpenStream) {
                        throw new AssertionError(
                                "Expected FirebasePerfUrlConnection calls in CompatNetworkFixtures under other-first, got: "
                                        + fixtureInvocations);
                    }
                    if (fixtureCallsLionscopeUrl) {
                        throw new AssertionError(
                                "Expected Lionscope to skip already-instrumented URL call sites under other-first (no double-wrap), got: "
                                        + fixtureInvocations);
                    }
                    Path reportPath = result.projectDir()
                            .resolve("app/build/reports/lionscope/instrumentation-report-debug.txt");
                    if (!Files.isRegularFile(reportPath)) {
                        throw new AssertionError("Expected Lionscope build report at " + reportPath);
                    }
                    String report = Files.readString(reportPath, StandardCharsets.UTF_8);
                    if (!report.contains("FirebasePerfUrlConnection.instrument")
                            || !report.contains("FirebasePerfUrlConnection.openStream")) {
                        throw new AssertionError(
                                "Expected build report to list missed FirebasePerfUrlConnection call sites under other-first:\n"
                                        + report);
                    }
                }
            });
        }
    },

    SENTRY("sentry", "Sentry Android Gradle plugin") {
        @Override
        public Map<String, String> rootPlugins(CompatVersions v) {
            return Map.of("io.sentry.android.gradle", v.sentryPlugin());
        }

        @Override
        public List<String> appPluginIds() {
            return List.of("io.sentry.android.gradle");
        }

        @Override
        public String dependenciesBlock(CompatVersions v) {
            return """
                    implementation("io.sentry:sentry-android:%1$s")
                    implementation("io.sentry:sentry-okhttp:%1$s")
                    implementation("io.sentry:sentry-android-sqlite:%1$s")
                    """.formatted(v.sentrySdk());
        }

        @Override
        public String extensionConfigBlock(CompatVersions v) {
            return """
                    sentry {
                        org.set("lionscope-compat-dummy")
                        projectName.set("lionscope-compat-dummy")
                        includeProguardMapping.set(false)
                        autoUploadProguardMapping.set(false)
                        includeNativeSources.set(false)
                        uploadNativeSymbols.set(false)
                        autoUploadNativeSymbols.set(false)
                        includeSourceContext.set(false)
                        autoUploadSourceContext.set(false)
                        includeDependenciesReport.set(false)
                        telemetry.set(false)
                        autoInstallation {
                            enabled.set(false)
                        }
                        tracingInstrumentation {
                            enabled.set(true)
                        }
                    }
                    """;
        }

        @Override
        public String manifestApplicationElements() {
            return """
                    <meta-data
                        android:name="io.sentry.dsn"
                        android:value="%s" />
                    <meta-data
                        android:name="io.sentry.auto-init"
                        android:value="false" />
                    """.formatted(DUMMY_SENTRY_DSN);
        }

        @Override
        public boolean expectsAsmVisitor() {
            return true;
        }

        @Override
        public String expectedVisitorClassSubstring() {
            return "io.sentry";
        }

        @Override
        public void verifyThirdPartyTransform(CompatBuildResult result, boolean combinedWithOthers) {
            boolean hasVisitor = result.registeredAsmVisitors().stream()
                    .anyMatch(v -> v.toLowerCase(java.util.Locale.ROOT).contains("sentry"));
            if (!hasVisitor) {
                throw new AssertionError(
                        "Expected Sentry AsmClassVisitorFactory in AGP visitorsList, got: "
                                + result.registeredAsmVisitors());
            }
            // Sentry instruments OkHttpClient (SentryOkHttpEventListener),
            // RealCall.getResponseWithInterceptorChain (SentryOkHttpInterceptor), and SQLite via ASM.
            boolean hasSentryRuntimeCall =
                    result.dex().anyClassMatchingInvokesPrefix("com.example.testapp.", "io.sentry.")
                            || result.dex().anyClassMatchingInvokesPrefix("okhttp3.", "io.sentry.");
            if (!hasSentryRuntimeCall) {
                throw new AssertionError(
                        "Expected Sentry ASM instrumentation references in DEX (app or okhttp3 -> io.sentry.*), "
                                + "CompatNetworkFixtures invocations: "
                                + result.dex().invocationsFrom("com.example.testapp.CompatNetworkFixtures"));
            }
        }

        @Override
        public List<CompatHookCheck> hookChecks() {
            return List.of(result -> {
                verifyOkHttpHookInDexAndReport(result);
                // SAGP 6.28.0 instruments okhttp3.OkHttpClient for SentryOkHttpEventListener and injects
                // SentryOkHttpInterceptor inside RealCall.getResponseWithInterceptorChain after
                // client.interceptors() returns (producing [app..., lionscope-auto, SentryOkHttpInterceptor,
                // RetryAndFollowUpInterceptor, ...]). Assert the actual DEX order in both apply orders.
                Map<String, List<String>> realCallChains = result.dex()
                        .methodInvocationsMatching(
                                "okhttp3.internal.connection.RealCall", "getResponseWithInterceptorChain");
                if (realCallChains.isEmpty()) {
                    throw new AssertionError(
                            "Expected okhttp3.internal.connection.RealCall.getResponseWithInterceptorChain* in DEX for "
                                    + result.scenario().id());
                }
                List<String> calls = realCallChains.values().iterator().next();
                int clientInterceptorsIdx = calls.indexOf("okhttp3.OkHttpClient.interceptors");
                int sentryInitIdx = -1;
                for (int i = 0; i < calls.size(); i++) {
                    String target = calls.get(i);
                    if (target.startsWith("io.sentry.") && target.endsWith("SentryOkHttpInterceptor.<init>")) {
                        sentryInitIdx = i;
                        break;
                    }
                }
                int retryInitIdx = calls.indexOf("okhttp3.internal.http.RetryAndFollowUpInterceptor.<init>");
                if (clientInterceptorsIdx < 0
                        || sentryInitIdx < 0
                        || retryInitIdx < 0
                        || !(clientInterceptorsIdx < sentryInitIdx && sentryInitIdx < retryInitIdx)) {
                    throw new AssertionError(
                            "Expected RealCall.getResponseWithInterceptorChain DEX order "
                                    + "[OkHttpClient.interceptors -> SentryOkHttpInterceptor.<init> -> "
                                    + "RetryAndFollowUpInterceptor.<init>] in "
                                    + result.scenario().id()
                                    + " (indices: interceptors="
                                    + clientInterceptorsIdx
                                    + ", sentry="
                                    + sentryInitIdx
                                    + ", retry="
                                    + retryInitIdx
                                    + "), actual calls="
                                    + calls);
                }
                // Issue #82: Verify Lionscope SqliteHooks coexist with Sentry's SQLite instrumentation in DEX
                // across both apply orders without D8 warnings.
                var sqliteDbInvocations =
                        result.dex().invocationsFrom("androidx.sqlite.db.framework.FrameworkSQLiteDatabase");
                var sqliteStmtInvocations =
                        result.dex().invocationsFrom("androidx.sqlite.db.framework.FrameworkSQLiteStatement");
                if (!sqliteDbInvocations.contains("io.github.risyadul.lionscope.hooks.SqliteHooks.beginQuery")
                        || !sqliteDbInvocations.contains("io.github.risyadul.lionscope.hooks.SqliteHooks.beginSql")
                        || !sqliteDbInvocations.contains("io.github.risyadul.lionscope.hooks.SqliteHooks.end")) {
                    throw new AssertionError(
                            "Expected FrameworkSQLiteDatabase to invoke SqliteHooks in "
                                    + result.scenario().id()
                                    + ", invocations were: "
                                    + sqliteDbInvocations);
                }
                if (!sqliteStmtInvocations.contains("io.github.risyadul.lionscope.hooks.SqliteHooks.beginStatement")
                        || !sqliteStmtInvocations.contains("io.github.risyadul.lionscope.hooks.SqliteHooks.end")) {
                    throw new AssertionError(
                            "Expected FrameworkSQLiteStatement to invoke SqliteHooks in "
                                    + result.scenario().id()
                                    + ", invocations were: "
                                    + sqliteStmtInvocations);
                }
            });
        }
    },

    HILT("hilt", "Hilt Android") {
        @Override
        public Map<String, String> rootPlugins(CompatVersions v) {
            Map<String, String> map = new LinkedHashMap<>();
            map.put("com.google.devtools.ksp", v.ksp());
            map.put("com.google.dagger.hilt.android", v.hilt());
            return map;
        }

        @Override
        public List<String> appPluginIds() {
            return List.of("com.google.devtools.ksp", "com.google.dagger.hilt.android");
        }

        @Override
        public String dependenciesBlock(CompatVersions v) {
            return """
                    implementation("com.google.dagger:hilt-android:%1$s")
                    ksp("com.google.dagger:hilt-compiler:%1$s")
                    """.formatted(v.hilt());
        }

        @Override
        public String applicationClassName() {
            return ".CompatHiltApplication";
        }

        @Override
        public String manifestApplicationElements() {
            return """
                    <activity
                        android:name=".CompatHiltActivity"
                        android:exported="false" />
                    """;
        }

        @Override
        public void writeExtraFiles(Path appDir) throws IOException {
            Path srcDir = appDir.resolve("src/main/java/com/example/testapp");
            Files.createDirectories(srcDir);
            Files.writeString(
                    srcDir.resolve("CompatHiltApplication.kt"),
                    """
                    package com.example.testapp

                    import android.app.Application
                    import dagger.hilt.android.HiltAndroidApp

                    @HiltAndroidApp
                    class CompatHiltApplication : Application()
                    """,
                    StandardCharsets.UTF_8);
            Files.writeString(
                    srcDir.resolve("CompatHiltFixtures.kt"),
                    """
                    package com.example.testapp

                    import android.os.Bundle
                    import androidx.appcompat.app.AppCompatActivity
                    import androidx.fragment.app.Fragment
                    import dagger.hilt.android.AndroidEntryPoint
                    import javax.inject.Inject

                    class CompatGreeting @Inject constructor() {
                        fun text(): String = "hilt-ok"
                    }

                    @AndroidEntryPoint
                    class CompatHiltActivity : AppCompatActivity() {
                        @Inject lateinit var greeting: CompatGreeting

                        override fun onCreate(savedInstanceState: Bundle?) {
                            super.onCreate(savedInstanceState)
                            greeting.text()
                        }
                    }

                    @AndroidEntryPoint
                    class CompatHiltFragment : Fragment() {
                        @Inject lateinit var greeting: CompatGreeting

                        override fun onCreate(savedInstanceState: Bundle?) {
                            super.onCreate(savedInstanceState)
                            greeting.text()
                        }
                    }
                    """,
                    StandardCharsets.UTF_8);
        }

        @Override
        public boolean expectsAsmVisitor() {
            return true;
        }

        @Override
        public String expectedVisitorClassSubstring() {
            return "dagger.hilt";
        }

        @Override
        public void verifyThirdPartyTransform(CompatBuildResult result, boolean combinedWithOthers) {
            boolean hasVisitor = result.registeredAsmVisitors().stream()
                    .anyMatch(v -> v.toLowerCase(java.util.Locale.ROOT).contains("hilt"));
            if (!hasVisitor) {
                throw new AssertionError(
                        "Expected Hilt AsmClassVisitorFactory in AGP visitorsList, got: "
                                + result.registeredAsmVisitors());
            }
            String actualSuper = result.dex().superclassOf("com.example.testapp.CompatHiltActivity");
            if (!"com.example.testapp.Hilt_CompatHiltActivity".equals(actualSuper)) {
                throw new AssertionError(
                        "Expected Hilt bytecode transform to rewrite CompatHiltActivity superclass to "
                                + "com.example.testapp.Hilt_CompatHiltActivity, got: "
                                + actualSuper);
            }
            String fragSuper = result.dex().superclassOf("com.example.testapp.CompatHiltFragment");
            if (!"com.example.testapp.Hilt_CompatHiltFragment".equals(fragSuper)) {
                throw new AssertionError(
                        "Expected Hilt bytecode transform to rewrite CompatHiltFragment superclass to "
                                + "com.example.testapp.Hilt_CompatHiltFragment, got: "
                                + fragSuper);
            }
        }
    },

    SERIALIZATION_PARCELIZE("serialization-parcelize", "kotlinx-serialization and Parcelize") {
        @Override
        public Map<String, String> rootPlugins(CompatVersions v) {
            Map<String, String> map = new LinkedHashMap<>();
            map.put("org.jetbrains.kotlin.plugin.serialization", v.kotlin());
            map.put("org.jetbrains.kotlin.plugin.parcelize", v.kotlin());
            return map;
        }

        @Override
        public List<String> appPluginIds() {
            return List.of("org.jetbrains.kotlin.plugin.serialization", "org.jetbrains.kotlin.plugin.parcelize");
        }

        @Override
        public String dependenciesBlock(CompatVersions v) {
            return """
                    implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:%s")
                    """.formatted(v.kotlinxSerializationJson());
        }

        @Override
        public void writeExtraFiles(Path appDir) throws IOException {
            Path srcDir = appDir.resolve("src/main/java/com/example/testapp");
            Files.createDirectories(srcDir);
            Files.writeString(
                    srcDir.resolve("CompatSerializationParcelizeFixtures.kt"),
                    """
                    package com.example.testapp

                    import android.os.Parcelable
                    import kotlinx.parcelize.Parcelize
                    import kotlinx.serialization.Serializable
                    import kotlinx.serialization.encodeToString
                    import kotlinx.serialization.json.Json

                    @Serializable
                    data class CompatSerializablePayload(
                        val id: Int,
                        val tag: String,
                    )

                    @Parcelize
                    data class CompatParcelablePayload(
                        val id: Int,
                        val name: String,
                    ) : Parcelable

                    object CompatSerializationParcelizeFixtures {
                        fun encodeSample(): String =
                            Json.encodeToString(CompatSerializablePayload(1, "compat"))

                        fun parcelSample(): CompatParcelablePayload =
                            CompatParcelablePayload(1, "compat")
                    }
                    """,
                    StandardCharsets.UTF_8);
        }

        @Override
        public boolean expectsAsmVisitor() {
            return false;
        }

        @Override
        public String expectedVisitorClassSubstring() {
            return "";
        }

        @Override
        public void verifyThirdPartyTransform(CompatBuildResult result, boolean combinedWithOthers) {
            if (!result.dex().hasClass("com.example.testapp.CompatSerializablePayload$$serializer")) {
                throw new AssertionError(
                        "Expected kotlinx-serialization generated $$serializer class in DEX; app classes: "
                                + result.dex().classesMatchingPrefix("com.example.testapp."));
            }
            if (!result.dex().hasClass("com.example.testapp.CompatParcelablePayload$Creator")) {
                throw new AssertionError(
                        "Expected Parcelize generated Creator class in DEX; app classes: "
                                + result.dex().classesMatchingPrefix("com.example.testapp."));
            }
        }
    },

    JACOCO("jacoco", "JaCoCo (AGP test coverage)") {
        @Override
        public Map<String, String> rootPlugins(CompatVersions v) {
            return Collections.emptyMap();
        }

        @Override
        public List<String> appPluginIds() {
            return Collections.emptyList();
        }

        @Override
        public String androidBlockAdditions(CompatVersions v) {
            return """
                    buildTypes {
                        debug {
                            enableUnitTestCoverage = true
                            enableAndroidTestCoverage = true
                        }
                    }
                    testCoverage {
                        jacocoVersion = "%s"
                    }
                    """.formatted(v.jacocoTool());
        }

        @Override
        public boolean expectsAsmVisitor() {
            return false;
        }

        @Override
        public String expectedVisitorClassSubstring() {
            return "";
        }

        @Override
        public void verifyThirdPartyTransform(CompatBuildResult result, boolean combinedWithOthers) {
            if (!result.dex().methodsOf("com.example.testapp.CompatNetworkFixtures").contains("$jacocoInit")) {
                throw new AssertionError(
                        "Expected JaCoCo $jacocoInit coverage probe in CompatNetworkFixtures, methods were: "
                                + result.dex().methodsOf("com.example.testapp.CompatNetworkFixtures"));
            }
        }
    },

    NEW_RELIC("newrelic", "New Relic Android Agent (APM)") {
        @Override
        public Map<String, String> rootPlugins(CompatVersions v) {
            return Map.of("com.newrelic.agent.android", v.newRelic());
        }

        @Override
        public List<String> appPluginIds() {
            return List.of("com.newrelic.agent.android");
        }

        @Override
        public String dependenciesBlock(CompatVersions v) {
            return """
                    implementation("com.newrelic.agent.android:android-agent:%s")
                    """.formatted(v.newRelic());
        }

        @Override
        public String extensionConfigBlock(CompatVersions v) {
            return """
                    newrelic {
                        uploadMapsForVariant("")
                    }
                    """;
        }

        @Override
        public boolean expectsAsmVisitor() {
            // New Relic 7.8.6 uses ScopedArtifacts (ClassTransformWrapperTask) on AGP 8.x and
            // AsmClassVisitorFactory (TraceClassVisitorFactory) on AGP 9+.
            return false;
        }

        @Override
        public String expectedVisitorClassSubstring() {
            return "newrelic";
        }

        @Override
        public void verifyThirdPartyTransform(CompatBuildResult result, boolean combinedWithOthers) {
            boolean hasVisitor = result.registeredAsmVisitors().stream()
                    .anyMatch(v -> v.toLowerCase(java.util.Locale.ROOT).contains("newrelic"));
            boolean hasTransformTask = result.executedTaskPaths().stream()
                    .anyMatch(t -> t.toLowerCase(java.util.Locale.ROOT).contains("newrelic")
                            && t.toLowerCase(java.util.Locale.ROOT).contains("transform"));
            if (!hasVisitor && !hasTransformTask) {
                throw new AssertionError(
                        "Expected New Relic ASM visitor or ScopedArtifacts transform task to run; visitors="
                                + result.registeredAsmVisitors()
                                + ", tasks="
                                + result.executedTaskPaths());
            }
            boolean hasNewRelicInstrumentation = result.dex()
                    .anyClassMatchingInvokesPrefix("com.example.testapp.", "com.newrelic.agent.android.");
            if (!hasNewRelicInstrumentation) {
                throw new AssertionError(
                        "Expected New Relic bytecode instrumentation calls in com.example.testapp.*, invocations were: "
                                + result.dex().invocationsFrom("com.example.testapp.CompatNetworkFixtures")
                                + " / MainActivity: "
                                + result.dex().invocationsFrom("com.example.testapp.MainActivity"));
            }
        }

        @Override
        public List<CompatHookCheck> hookChecks() {
            return List.of(CompatPluginSpec::verifyOkHttpHookInDexAndReport, result -> {
                var fixtureInvocations = result.dex().invocationsFrom("com.example.testapp.CompatNetworkFixtures");
                var urlHooksInvocations = result.dex().invocationsFrom("io.github.risyadul.lionscope.hooks.UrlHooks");
                boolean firebaseRanFirst = result.scenario().plugins().contains(FIREBASE_PERF)
                        && result.scenario().applyOrder() == ApplyOrder.OTHER_FIRST;

                if (firebaseRanFirst) {
                    // Firebase Perf already claimed the call sites in ASM; ensure no Lionscope double-wrap.
                    if (fixtureInvocations.contains("io.github.risyadul.lionscope.hooks.UrlHooks.openConnection")) {
                        throw new AssertionError(
                                "Expected no double-wrap with Firebase Perf + New Relic in other-first, got: "
                                        + fixtureInvocations);
                    }
                    return;
                }

                // On AGP 8.x New Relic runs in ScopedArtifacts after ASM in both apply orders: Lionscope rewrites
                // CompatNetworkFixtures call sites to UrlHooks, and New Relic instruments the single underlying
                // URL.openConnection() inside UrlHooks (no double-wrapping at the call site).
                if (!fixtureInvocations.contains("io.github.risyadul.lionscope.hooks.UrlHooks.openConnection")
                        || !fixtureInvocations.contains("io.github.risyadul.lionscope.hooks.UrlHooks.openStream")) {
                    throw new AssertionError(
                            "Expected Lionscope UrlHooks calls in CompatNetworkFixtures with New Relic, got: "
                                    + fixtureInvocations);
                }
                if (fixtureInvocations.contains(
                        "com.newrelic.agent.android.instrumentation.URLConnectionInstrumentation.openConnection")) {
                    throw new AssertionError(
                            "Expected no New Relic URLConnection double-wrap in CompatNetworkFixtures, got: "
                                    + fixtureInvocations);
                }
                if (!urlHooksInvocations.contains(
                        "com.newrelic.agent.android.instrumentation.URLConnectionInstrumentation.openConnection")) {
                    throw new AssertionError(
                            "Expected New Relic to instrument UrlHooks.openConnection once, got: "
                                    + urlHooksInvocations);
                }
            });
        }
    };

    /** Dummy non-routable Google Services JSON (uses a clearly non-secret placeholder key). */
    public static final String DUMMY_GOOGLE_SERVICES_JSON = """
            {
              "project_info": {
                "project_number": "000000000000",
                "project_id": "lionscope-compat-dummy",
                "storage_bucket": "lionscope-compat-dummy.invalid"
              },
              "client": [
                {
                  "client_info": {
                    "mobilesdk_app_id": "1:000000000000:android:0000000000000000000000",
                    "android_client_info": {
                      "package_name": "com.example.testapp"
                    }
                  },
                  "oauth_client": [],
                  "api_key": [
                    {
                      "current_key": "lionscope-dummy-not-a-real-api-key"
                    }
                  ],
                  "services": {
                    "appinvite_service": {
                      "other_platform_oauth_client": []
                    }
                  }
                }
              ],
              "configuration_version": "1"
            }
            """;

    /** Dummy RFC 2606 .invalid DSN that can never route telemetry anywhere. */
    public static final String DUMMY_SENTRY_DSN = "https://00000000000000000000000000000000@example.invalid/0";

    private final String id;
    private final String displayName;

    CompatPluginSpec(String id, String displayName) {
        this.id = id;
        this.displayName = displayName;
    }

    public String id() {
        return id;
    }

    public String displayName() {
        return displayName;
    }

    public abstract Map<String, String> rootPlugins(CompatVersions versions);

    public abstract List<String> appPluginIds();

    public String dependenciesBlock(CompatVersions versions) {
        return "";
    }

    public String androidBlockAdditions(CompatVersions versions) {
        return "";
    }

    public String extensionConfigBlock(CompatVersions versions) {
        return "";
    }

    public String applicationClassName() {
        return null;
    }

    public String manifestApplicationElements() {
        return "";
    }

    public void writeExtraFiles(Path appDir) throws IOException {}

    public abstract boolean expectsAsmVisitor();

    public abstract String expectedVisitorClassSubstring();

    public abstract void verifyThirdPartyTransform(CompatBuildResult result, boolean combinedWithOthers);

    /**
     * Hook-specific checks attached to this plugin row.
     */
    public List<CompatHookCheck> hookChecks() {
        return Collections.emptyList();
    }

    static void verifyOkHttpHookInDexAndReport(CompatBuildResult result) throws IOException {
        if (!result.dex()
                .invocationsFrom("okhttp3.OkHttpClient")
                .contains("io.github.risyadul.lionscope.hooks.OkHttpHooks.interceptors")) {
            throw new AssertionError(
                    "Expected okhttp3.OkHttpClient to invoke OkHttpHooks.interceptors in "
                            + result.scenario().id()
                            + ", got: "
                            + result.dex().invocationsFrom("okhttp3.OkHttpClient"));
        }
        Path reportPath = result.projectDir().resolve("app/build/reports/lionscope/instrumentation-report-debug.txt");
        if (!Files.isRegularFile(reportPath)) {
            throw new AssertionError(
                    "Expected instrumentation-report-debug.txt in " + result.scenario().id() + " at " + reportPath);
        }
        String report = Files.readString(reportPath, StandardCharsets.UTF_8);
        if (!report.contains("OkHttpHooks.interceptors: 1")) {
            throw new AssertionError(
                    "Expected OkHttpHooks.interceptors: 1 in build report for "
                            + result.scenario().id()
                            + ", got:\n"
                            + report);
        }
    }
}
