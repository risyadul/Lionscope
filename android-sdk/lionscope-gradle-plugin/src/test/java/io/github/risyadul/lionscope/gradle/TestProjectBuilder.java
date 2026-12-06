package io.github.risyadul.lionscope.gradle;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.stream.Stream;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;
import javax.tools.JavaCompiler;
import javax.tools.ToolProvider;
import org.gradle.testkit.runner.GradleRunner;

/**
 * Shared fixture helper for Gradle TestKit tests: generates minimal self-contained synthetic SDK AARs in a
 * local Maven repository and minimal Android application/library Gradle projects.
 */
public final class TestProjectBuilder {

    static final String PLUGIN_VERSION = System.getProperty("lionscope.pluginVersion", "0.14.0");
    static final String PLUGIN_REPO_DIR = System.getProperty("lionscope.pluginRepoDir", "");
    static final String ANDROID_SDK_DIR = System.getProperty("lionscope.androidSdkDir", "");
    static final String TESTKIT_DIR = System.getProperty("lionscope.testKitDir", "");
    static final String DEFAULT_AGP = "8.9.1";
    static final String DEFAULT_GRADLE = "8.11.1";

    private TestProjectBuilder() {}

    static GradleRunner gradleRunner(Path projectDir, String gradleVersion, String... args) {
        GradleRunner runner = GradleRunner.create()
                .withProjectDir(projectDir.toFile())
                .withGradleVersion(gradleVersion)
                .withArguments(args);
        if (!TESTKIT_DIR.isEmpty()) {
            runner.withTestKitDir(Path.of(TESTKIT_DIR).toFile());
        }
        return runner;
    }

    /**
     * Populates a local Maven repository with synthetic {@code lionscope} and {@code lionscope-noop} AARs
     * for the given versions.
     */
    public static void publishSyntheticSdkArtifacts(Path mavenRepoDir, String... versions) throws IOException {
        for (String version : versions) {
            publishSdkAar(mavenRepoDir, "lionscope", version, true);
            publishSdkAar(mavenRepoDir, "lionscope-noop", version, false);
        }
    }

    /**
     * Publishes a synthetic external Maven JAR artifact into {@code mavenRepoDir} compiled from the given
     * Java sources (used by TestKit tests for OkHttp 3, Room 3, and APM wrapper fixtures without network).
     */
    static void publishSyntheticJarArtifact(
            Path mavenRepoDir,
            String group,
            String artifact,
            String version,
            Map<String, String> javaSources)
            throws IOException {
        publishSyntheticJarArtifactWithClasspath(mavenRepoDir, group, artifact, version, List.of(), javaSources);
    }

    static void publishSyntheticJarArtifactWithClasspath(
            Path mavenRepoDir,
            String group,
            String artifact,
            String version,
            List<Path> compileClasspath,
            Map<String, String> javaSources)
            throws IOException {
        Path artifactDir = mavenRepoDir.resolve(group.replace('.', '/') + "/" + artifact + "/" + version);
        Files.createDirectories(artifactDir);

        String pom = """
                <?xml version="1.0" encoding="UTF-8"?>
                <project xmlns="http://maven.apache.org/POM/4.0.0">
                  <modelVersion>4.0.0</modelVersion>
                  <groupId>%s</groupId>
                  <artifactId>%s</artifactId>
                  <version>%s</version>
                  <packaging>jar</packaging>
                </project>
                """.formatted(group, artifact, version);
        Files.writeString(artifactDir.resolve(artifact + "-" + version + ".pom"), pom, StandardCharsets.UTF_8);

        byte[] jarBytes = compileToJar(javaSources, Map.of(), compileClasspath);
        Files.write(artifactDir.resolve(artifact + "-" + version + ".jar"), jarBytes);
    }

    private static void publishSdkAar(Path repoDir, String artifactId, String version, boolean debugSdk)
            throws IOException {
        Path artifactDir = repoDir.resolve("com/github/risyadul/Lionscope/" + artifactId + "/" + version);
        Files.createDirectories(artifactDir);

        String pom = """
                <?xml version="1.0" encoding="UTF-8"?>
                <project xmlns="http://maven.apache.org/POM/4.0.0">
                  <modelVersion>4.0.0</modelVersion>
                  <groupId>com.github.risyadul.Lionscope</groupId>
                  <artifactId>%s</artifactId>
                  <version>%s</version>
                  <packaging>aar</packaging>
                </project>
                """.formatted(artifactId, version);
        Files.writeString(artifactDir.resolve(artifactId + "-" + version + ".pom"), pom, StandardCharsets.UTF_8);

        Map<String, String> sources = new LinkedHashMap<>();
        sources.put(
                "io/github/risyadul/lionscope/Lionscope.java",
                """
                package io.github.risyadul.lionscope;
                public final class Lionscope {
                    public static final String VERSION = "%s";
                    public static void reportFullyDrawn() {}
                    public static boolean isActive() { return %s; }
                }
                """.formatted(version, debugSdk ? "true" : "false"));
        sources.put(
                "io/github/risyadul/lionscope/probe/Probe.java",
                """
                package io.github.risyadul.lionscope.probe;
                public final class Probe {
                    public static final long OFF = Long.MIN_VALUE;
                    public static long i() { return OFF; }
                    public static void o(long t, int id) {}
                    public static long ci() { return OFF; }
                    public static void co(long t, int id) {}
                }
                """);
        sources.put(
                "io/github/risyadul/lionscope/hooks/OkHttpHooks.java",
                """
                package io.github.risyadul.lionscope.hooks;
                import java.util.List;
                public final class OkHttpHooks {
                    private OkHttpHooks() {}
                    public static <T> List<T> interceptors(Object client, List<T> interceptors) {
                        return interceptors;
                    }
                    public static void markExcluded(Object client) {}
                    public static void onNewBuilder(Object client, Object builder) {}
                    public static void onBuild(Object builder, Object client) {}
                }
                """);
        sources.put(
                "io/github/risyadul/lionscope/hooks/UrlHooks.java",
                """
                package io.github.risyadul.lionscope.hooks;
                import java.io.IOException;
                import java.io.InputStream;
                import java.net.Proxy;
                import java.net.URL;
                import java.net.URLConnection;
                public final class UrlHooks {
                    public static URLConnection openConnection(URL url) throws IOException {
                        return url.openConnection();
                    }
                    public static URLConnection openConnection(URL url, Proxy proxy) throws IOException {
                        return url.openConnection(proxy);
                    }
                    public static InputStream openStream(URL url) throws IOException {
                        return openConnection(url).getInputStream();
                    }
                }
                """);
        sources.put(
                "io/github/risyadul/lionscope/hooks/NavHooks.java",
                """
                package io.github.risyadul.lionscope.hooks;
                public final class NavHooks {
                    private NavHooks() {}
                    public static void created(Object navController) {}
                }
                """);
        sources.put(
                "io/github/risyadul/lionscope/hooks/RoomHooks.java",
                """
                package io.github.risyadul.lionscope.hooks;
                public final class RoomHooks {
                    private RoomHooks() {}
                    public static void built(Object database) {}
                }
                """);
        sources.put(
                "io/github/risyadul/lionscope/hooks/SqliteHooks.java",
                """
                package io.github.risyadul.lionscope.hooks;
                public final class SqliteHooks {
                    private SqliteHooks() {}
                    public static void onCompileStatement(String sql, Object statement) {}
                    public static Object beginQuery(Object database, Object supportQuery) { return null; }
                    public static Object beginSql(Object database, String sql) { return null; }
                    public static Object beginInsert(Object database, String table) { return null; }
                    public static Object beginStatement(Object statement) { return null; }
                    public static void end(Object token) {}
                }
                """);
        sources.put(
                "io/github/risyadul/lionscope/hooks/InflateHooks.java",
                """
                package io.github.risyadul.lionscope.hooks;
                import android.app.Activity;
                import android.view.LayoutInflater;
                import android.view.View;
                import android.view.ViewGroup;
                import org.xmlpull.v1.XmlPullParser;
                public final class InflateHooks {
                    private InflateHooks() {}
                    public static View inflate(LayoutInflater inflater, int resource, ViewGroup root) {
                        return inflater.inflate(resource, root);
                    }
                    public static View inflate(LayoutInflater inflater, int resource, ViewGroup root, boolean attachToRoot) {
                        return inflater.inflate(resource, root, attachToRoot);
                    }
                    public static View inflate(LayoutInflater inflater, XmlPullParser parser, ViewGroup root) {
                        return inflater.inflate(parser, root);
                    }
                    public static View inflate(LayoutInflater inflater, XmlPullParser parser, ViewGroup root, boolean attachToRoot) {
                        return inflater.inflate(parser, root, attachToRoot);
                    }
                    public static void setContentView(Activity activity, int layoutResID) {
                        activity.setContentView(layoutResID);
                    }
                    public static void setContentView(Activity activity, View view) {
                        activity.setContentView(view);
                    }
                    public static void setContentView(Activity activity, View view, ViewGroup.LayoutParams params) {
                        activity.setContentView(view, params);
                    }
                }
                """);
        sources.put(
                "io/github/risyadul/lionscope/hooks/ImageHooks.java",
                """
                package io.github.risyadul.lionscope.hooks;
                public final class ImageHooks {
                    private ImageHooks() {}
                    public static void onGlideBuild(Object glideBuilder) {}
                    public static void onGlideRequestStarted(Object request, Object target, Object model) {}
                    public static void onGlideRequestCancelled(Object request, Object target) {}
                    public static Object wrapCoil2EventListenerFactory(Object existingFactory) { return existingFactory; }
                    public static Object wrapCoil3EventListenerFactory(Object existingFactory) { return existingFactory; }
                }
                """);
        if (debugSdk) {
            sources.put(
                    "io/github/risyadul/lionscope/LionscopeRuntime.java",
                    """
                    package io.github.risyadul.lionscope;
                    public final class LionscopeRuntime {
                        public static void install() {}
                    }
                    """);
            sources.put(
                    "io/github/risyadul/lionscope/LionscopeInitializer.java",
                    """
                    package io.github.risyadul.lionscope;
                    public final class LionscopeInitializer {
                        public void init() { LionscopeRuntime.install(); }
                    }
                    """);
        }

        byte[] classesJar = compileToJar(sources, androidCompileStubs(), List.of());
        String manifest = debugSdk
                ? """
                <?xml version="1.0" encoding="utf-8"?>
                <manifest xmlns:android="http://schemas.android.com/apk/res/android"
                    xmlns:tools="http://schemas.android.com/tools"
                    package="io.github.risyadul.lionscope">
                    <application>
                        <provider
                            android:name="androidx.startup.InitializationProvider"
                            android:authorities="${applicationId}.androidx-startup"
                            android:exported="false"
                            tools:node="merge">
                            <meta-data
                                android:name="io.github.risyadul.lionscope.LionscopeInitializer"
                                android:value="androidx.startup" />
                        </provider>
                    </application>
                </manifest>
                """
                : """
                <?xml version="1.0" encoding="utf-8"?>
                <manifest package="io.github.risyadul.lionscope.noop" />
                """;

        Path aarFile = artifactDir.resolve(artifactId + "-" + version + ".aar");
        try (ZipOutputStream zos = new ZipOutputStream(Files.newOutputStream(aarFile))) {
            zos.putNextEntry(new ZipEntry("AndroidManifest.xml"));
            zos.write(manifest.getBytes(StandardCharsets.UTF_8));
            zos.closeEntry();

            zos.putNextEntry(new ZipEntry("classes.jar"));
            zos.write(classesJar);
            zos.closeEntry();
        }
    }

    private static Map<String, String> androidCompileStubs() {
        Map<String, String> stubs = new LinkedHashMap<>();
        stubs.put(
                "org/xmlpull/v1/XmlPullParser.java",
                "package org.xmlpull.v1; public interface XmlPullParser {}");
        stubs.put(
                "android/view/View.java",
                "package android.view; public class View {}");
        stubs.put(
                "android/view/ViewGroup.java",
                "package android.view; public class ViewGroup extends View { public static class LayoutParams {} }");
        stubs.put(
                "android/view/LayoutInflater.java",
                """
                package android.view;
                import org.xmlpull.v1.XmlPullParser;
                public abstract class LayoutInflater {
                    public View inflate(int resource, ViewGroup root) { return null; }
                    public View inflate(int resource, ViewGroup root, boolean attachToRoot) { return null; }
                    public View inflate(XmlPullParser parser, ViewGroup root) { return null; }
                    public View inflate(XmlPullParser parser, ViewGroup root, boolean attachToRoot) { return null; }
                }
                """);
        stubs.put(
                "android/app/Activity.java",
                """
                package android.app;
                import android.view.View;
                import android.view.ViewGroup;
                public class Activity {
                    public void setContentView(int layoutResID) {}
                    public void setContentView(View view) {}
                    public void setContentView(View view, ViewGroup.LayoutParams params) {}
                }
                """);
        return stubs;
    }

    private static byte[] compileToJar(Map<String, String> sources) throws IOException {
        return compileToJar(sources, Map.of(), List.of());
    }

    private static byte[] compileToJar(
            Map<String, String> sources, Map<String, String> compileOnlyStubs, List<Path> compileClasspath)
            throws IOException {
        Path tempRoot = Files.createTempDirectory("lionscope-test-aar-");
        try {
            Path srcDir = tempRoot.resolve("src");
            Path outDir = tempRoot.resolve("classes");
            Files.createDirectories(srcDir);
            Files.createDirectories(outDir);

            Path stubOutDir = null;
            if (!compileOnlyStubs.isEmpty()) {
                Path stubSrcDir = tempRoot.resolve("stub-src");
                stubOutDir = tempRoot.resolve("stub-classes");
                Files.createDirectories(stubSrcDir);
                Files.createDirectories(stubOutDir);
                List<String> stubFiles = new ArrayList<>();
                for (Map.Entry<String, String> entry : compileOnlyStubs.entrySet()) {
                    Path file = stubSrcDir.resolve(entry.getKey());
                    Files.createDirectories(file.getParent());
                    Files.writeString(file, entry.getValue(), StandardCharsets.UTF_8);
                    stubFiles.add(file.toString());
                }
                JavaCompiler compiler = ToolProvider.getSystemJavaCompiler();
                List<String> stubArgs = new ArrayList<>();
                stubArgs.add("--release");
                stubArgs.add("8");
                stubArgs.add("-d");
                stubArgs.add(stubOutDir.toString());
                stubArgs.addAll(stubFiles);
                ByteArrayOutputStream stubErr = new ByteArrayOutputStream();
                int stubRc = compiler.run(null, null, stubErr, stubArgs.toArray(new String[0]));
                if (stubRc != 0) {
                    throw new IOException("javac stubs failed: " + stubErr.toString(StandardCharsets.UTF_8));
                }
            }

            List<String> javaFiles = new ArrayList<>();
            for (Map.Entry<String, String> entry : sources.entrySet()) {
                Path file = srcDir.resolve(entry.getKey());
                Files.createDirectories(file.getParent());
                Files.writeString(file, entry.getValue(), StandardCharsets.UTF_8);
                javaFiles.add(file.toString());
            }

            JavaCompiler compiler = ToolProvider.getSystemJavaCompiler();
            List<String> args = new ArrayList<>();
            args.add("--release");
            args.add("8");
            List<String> classpathEntries = new ArrayList<>();
            if (stubOutDir != null) {
                classpathEntries.add(stubOutDir.toString());
            }
            if (compileClasspath != null) {
                for (Path cpEntry : compileClasspath) {
                    classpathEntries.add(cpEntry.toString());
                }
            }
            if (!classpathEntries.isEmpty()) {
                args.add("-cp");
                args.add(String.join(java.io.File.pathSeparator, classpathEntries));
            }
            args.add("-d");
            args.add(outDir.toString());
            args.addAll(javaFiles);
            ByteArrayOutputStream err = new ByteArrayOutputStream();
            int rc = compiler.run(null, null, err, args.toArray(new String[0]));
            if (rc != 0) {
                throw new IOException("javac failed: " + err.toString(StandardCharsets.UTF_8));
            }

            ByteArrayOutputStream jarOut = new ByteArrayOutputStream();
            try (ZipOutputStream zos = new ZipOutputStream(jarOut);
                    Stream<Path> walk = Files.walk(outDir)) {
                List<Path> files = walk.filter(Files::isRegularFile).toList();
                for (Path file : files) {
                    String rel = outDir.relativize(file).toString().replace('\\', '/');
                    zos.putNextEntry(new ZipEntry(rel));
                    zos.write(Files.readAllBytes(file));
                    zos.closeEntry();
                }
            }
            return jarOut.toByteArray();
        } finally {
            deleteRecursively(tempRoot);
        }
    }

    static void writeLocalProperties(Path projectDir) throws IOException {
        String sdk = ANDROID_SDK_DIR;
        if (sdk.isEmpty()) {
            sdk = System.getenv("ANDROID_HOME");
        }
        if (sdk == null || sdk.isEmpty()) {
            throw new IllegalStateException("Android SDK path not found");
        }
        String escaped = sdk.replace("\\", "\\\\");
        Files.writeString(projectDir.resolve("local.properties"), "sdk.dir=" + escaped + "\n", StandardCharsets.UTF_8);
    }

    static void writeGradleProperties(Path projectDir, String extra) throws IOException {
        String content = """
                org.gradle.jvmargs=-Xmx2g -Dfile.encoding=UTF-8
                android.useAndroidX=true
                android.nonTransitiveRClass=true
                android.suppressUnsupportedCompileSdk=36
                """ + (extra == null ? "" : extra);
        Files.writeString(projectDir.resolve("gradle.properties"), content, StandardCharsets.UTF_8);
    }

    static void writeSettings(
            Path projectDir,
            Path sdkMavenRepo,
            Path buildCacheDir,
            String... subprojects)
            throws IOException {
        writeSettingsWithExtraRepo(projectDir, sdkMavenRepo, null, buildCacheDir, subprojects);
    }

    static void writeSettingsWithExtraRepo(
            Path projectDir,
            Path sdkMavenRepo,
            Path extraMavenRepo,
            Path buildCacheDir,
            String... subprojects)
            throws IOException {
        String pluginRepoUri = Path.of(PLUGIN_REPO_DIR).toUri().toString();
        StringBuilder sb = new StringBuilder();
        sb.append("pluginManagement {\n");
        sb.append("    repositories {\n");
        sb.append("        maven { url = uri(\"").append(pluginRepoUri).append("\") }\n");
        sb.append("        google()\n");
        sb.append("        mavenCentral()\n");
        sb.append("        gradlePluginPortal()\n");
        sb.append("    }\n");
        sb.append("}\n\n");
        sb.append("dependencyResolutionManagement {\n");
        sb.append("    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)\n");
        sb.append("    repositories {\n");
        if (sdkMavenRepo != null) {
            sb.append("        maven {\n");
            sb.append("            url = uri(\"").append(sdkMavenRepo.toUri()).append("\")\n");
            sb.append("            content { includeGroup(\"com.github.risyadul.Lionscope\") }\n");
            sb.append("        }\n");
        }
        if (extraMavenRepo != null) {
            sb.append("        maven { url = uri(\"").append(extraMavenRepo.toUri()).append("\") }\n");
        }
        sb.append("        google()\n");
        sb.append("        mavenCentral()\n");
        sb.append("    }\n");
        sb.append("}\n\n");
        if (buildCacheDir != null) {
            sb.append("buildCache {\n");
            sb.append("    local {\n");
            sb.append("        directory = file(\"").append(buildCacheDir.toAbsolutePath().toString().replace("\\", "\\\\")).append("\")\n");
            sb.append("    }\n");
            sb.append("}\n\n");
        }
        sb.append("rootProject.name = \"test-app\"\n");
        for (String sub : subprojects) {
            sb.append("include(\"").append(sub).append("\")\n");
        }
        Files.writeString(projectDir.resolve("settings.gradle.kts"), sb.toString(), StandardCharsets.UTF_8);
    }

    static void writeRootBuild(Path projectDir, String agpVersion) throws IOException {
        String content = """
                plugins {
                    id("com.android.application") version "%s" apply false
                    id("com.android.library") version "%s" apply false
                    id("io.github.risyadul.lionscope") version "%s" apply false
                }
                """.formatted(agpVersion, agpVersion, PLUGIN_VERSION);
        Files.writeString(projectDir.resolve("build.gradle.kts"), content, StandardCharsets.UTF_8);
    }

    static void writeMinimalAppModule(
            Path projectDir,
            String moduleDirName,
            String extraBuildGradle,
            String mainManifestXml,
            String appClassSource)
            throws IOException {
        writeMinimalAppModule(projectDir, moduleDirName, 36, extraBuildGradle, mainManifestXml, appClassSource);
    }

    static void writeMinimalAppModule(
            Path projectDir,
            String moduleDirName,
            int compileSdk,
            String extraBuildGradle,
            String mainManifestXml,
            String appClassSource)
            throws IOException {
        Path appDir = projectDir.resolve(moduleDirName);
        Files.createDirectories(appDir.resolve("src/main/java/com/example/testapp"));

        String buildKts = """
                plugins {
                    id("com.android.application")
                    id("io.github.risyadul.lionscope")
                }

                android {
                    namespace = "com.example.testapp"
                    compileSdk = %d

                    defaultConfig {
                        applicationId = "com.example.testapp"
                        minSdk = 23
                        targetSdk = %d
                        versionCode = 1
                        versionName = "1.0"
                    }

                    compileOptions {
                        sourceCompatibility = JavaVersion.VERSION_1_8
                        targetCompatibility = JavaVersion.VERSION_1_8
                    }
                }

                %s
                """.formatted(compileSdk, compileSdk, extraBuildGradle == null ? "" : extraBuildGradle);
        Files.writeString(appDir.resolve("build.gradle.kts"), buildKts, StandardCharsets.UTF_8);

        String manifest = mainManifestXml != null
                ? mainManifestXml
                : """
                <?xml version="1.0" encoding="utf-8"?>
                <manifest xmlns:android="http://schemas.android.com/apk/res/android">
                    <application android:label="TestApp">
                        <activity
                            android:name=".MainActivity"
                            android:exported="true">
                            <intent-filter>
                                <action android:name="android.intent.action.MAIN" />
                                <category android:name="android.intent.category.LAUNCHER" />
                            </intent-filter>
                        </activity>
                    </application>
                </manifest>
                """;
        Files.writeString(appDir.resolve("src/main/AndroidManifest.xml"), manifest, StandardCharsets.UTF_8);

        String source = appClassSource != null
                ? appClassSource
                : """
                package com.example.testapp;

                import android.app.Activity;
                import android.os.Bundle;
                import io.github.risyadul.lionscope.Lionscope;

                public class MainActivity extends Activity {
                    @Override
                    protected void onCreate(Bundle savedInstanceState) {
                        super.onCreate(savedInstanceState);
                        Lionscope.reportFullyDrawn();
                    }
                }
                """;
        Files.writeString(
                appDir.resolve("src/main/java/com/example/testapp/MainActivity.java"),
                source,
                StandardCharsets.UTF_8);
    }

    private static void deleteRecursively(Path dir) throws IOException {
        if (!Files.exists(dir)) {
            return;
        }
        try (Stream<Path> walk = Files.walk(dir)) {
            List<Path> paths = walk.sorted((a, b) -> b.compareTo(a)).toList();
            for (Path p : paths) {
                Files.deleteIfExists(p);
            }
        }
    }
}
