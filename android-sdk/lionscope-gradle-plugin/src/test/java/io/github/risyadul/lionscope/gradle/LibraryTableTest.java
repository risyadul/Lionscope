package io.github.risyadul.lionscope.gradle;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.io.File;
import java.io.IOException;
import java.lang.reflect.Method;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

/**
 * Unit tests for {@link LibraryTableBuilder}, {@link LibraryTable}, generated {@code LionscopeLibraries},
 * and {@link LibraryInfo}.
 */
public class LibraryTableTest {

    @Rule
    public TemporaryFolder tmp = new TemporaryFolder();

    @Test
    public void buildsCompressedDeterministicTableAndCompilesGeneratedLookupClass() throws Exception {
        File okhttpJar = writeFakeJar(
                "okhttp-4.12.0.jar",
                "okhttp3/OkHttpClient.class",
                "okhttp3/internal/http/RealInterceptorChain.class",
                "okhttp3/internal/connection/RealCall.class",
                "META-INF/versions/9/okhttp3/extra/Ignored.class",
                "module-info.class");
        File loggingJar = writeFakeJar(
                "logging-interceptor-4.12.0.jar",
                "okhttp3/logging/HttpLoggingInterceptor.class",
                "okhttp3/logging/internal/Utf8.class");
        File roomJar = writeFakeJar(
                "room-runtime-2.7.2.jar",
                "androidx/room/RoomDatabase.class",
                "androidx/room/util/DBUtil.class");
        File lionscopeJar = writeFakeJar(
                "lionscope-0.14.0.jar",
                "io/github/risyadul/lionscope/Lionscope.class",
                "io/github/risyadul/lionscope/hooks/UrlHooks.class");

        LibraryTable table = LibraryTableBuilder.build(List.of(
                new LibraryArtifactInput("com.squareup.okhttp3", "okhttp", "4.12.0", okhttpJar),
                new LibraryArtifactInput("com.squareup.okhttp3", "logging-interceptor", "4.12.0", loggingJar),
                new LibraryArtifactInput("androidx.room", "room-runtime", "2.7.2", roomJar),
                new LibraryArtifactInput(LionscopeGradlePlugin.SDK_GROUP, "lionscope", "0.14.0", lionscopeJar)));

        // Lionscope's own SDK is excluded from the third-party library table.
        assertNull(table.findLibrary(LionscopeGradlePlugin.SDK_GROUP + ":lionscope"));

        // Ancestor compression collapses okhttp3.internal.* into okhttp3, while preserving okhttp3.logging!
        assertEquals(
                Map.of(
                        "androidx.room", "androidx.room:room-runtime",
                        "okhttp3", "com.squareup.okhttp3:okhttp",
                        "okhttp3.logging", "com.squareup.okhttp3:logging-interceptor"),
                table.getPackageToCoordinate());

        assertEquals("com.squareup.okhttp3:okhttp", table.lookupClass("okhttp3.OkHttpClient").coordinate());
        assertEquals(
                "com.squareup.okhttp3:okhttp",
                table.lookupClass("okhttp3/internal/http/RealInterceptorChain").coordinate());
        assertEquals(
                "com.squareup.okhttp3:logging-interceptor",
                table.lookupClass("okhttp3.logging.internal.Utf8").coordinate());
        assertEquals("androidx.room:room-runtime", table.lookupClass("androidx.room.RoomDatabase").coordinate());
        assertNull(table.lookupClass("com.example.app.MainActivity"));

        // JSON round-trip preserves exact data.
        Path jsonFile = tmp.newFile("libraries.json").toPath();
        table.writeJson(jsonFile);
        LibraryTable reread = LibraryTable.readJson(jsonFile);
        assertEquals(table.getLibrariesByCoordinate(), reread.getLibrariesByCoordinate());
        assertEquals(table.getPackageToCoordinate(), reread.getPackageToCoordinate());

        // Generated LionscopeLibraries.java compiles cleanly under Java 8 and works at runtime!
        String generatedJava = table.generateJavaSource();
        Map<String, byte[]> compiled = BytecodeGoldenHarness.compileJava8(
                Map.of("io/github/risyadul/lionscope/internal/LionscopeLibraries.java", generatedJava));
        ClassLoader cl = BytecodeGoldenHarness.loadInMemory(compiled);
        Class<?> libsClass = cl.loadClass(LibraryTable.GENERATED_CLASS_NAME);
        Method libForClass = libsClass.getMethod("libraryForClass", String.class);
        Method verForClass = libsClass.getMethod("versionForClass", String.class);
        Method verForCoord = libsClass.getMethod("versionForCoordinate", String.class);

        assertEquals("com.squareup.okhttp3:okhttp", libForClass.invoke(null, "okhttp3.internal.http.Call"));
        assertEquals("4.12.0", verForClass.invoke(null, "okhttp3.internal.http.Call"));
        assertEquals(
                "com.squareup.okhttp3:logging-interceptor",
                libForClass.invoke(null, "okhttp3/logging/HttpLoggingInterceptor"));
        assertEquals("2.7.2", verForCoord.invoke(null, "androidx.room:room-runtime"));
        assertNull(libForClass.invoke(null, "com.example.app.MainActivity"));
    }

    @Test
    public void splitPackagesResolveDeterministicallyByClassCountThenCoordinate() throws Exception {
        File libA = writeFakeJar("lib-a.jar", "com/shared/One.class");
        File libB = writeFakeJar("lib-b.jar", "com/shared/Two.class", "com/shared/Three.class");

        LibraryTable first = LibraryTableBuilder.build(List.of(
                new LibraryArtifactInput("com.example", "a", "1.0.0", libA),
                new LibraryArtifactInput("com.example", "b", "1.0.0", libB)));
        LibraryTable reversed = LibraryTableBuilder.build(List.of(
                new LibraryArtifactInput("com.example", "b", "1.0.0", libB),
                new LibraryArtifactInput("com.example", "a", "1.0.0", libA)));

        assertEquals("com.example:b", first.lookupPackage("com.shared").coordinate());
        assertEquals(first.getPackageToCoordinate(), reversed.getPackageToCoordinate());
    }

    @Test
    public void parsesMajorAndMinorVersionsCorrectly() {
        assertEquals(3, new LibraryInfo("com.squareup.okhttp3", "okhttp", "3.14.9").majorVersion());
        assertEquals(14, new LibraryInfo("com.squareup.okhttp3", "okhttp", "3.14.9").minorVersion());
        assertEquals(4, new LibraryInfo("com.squareup.okhttp3", "okhttp", "4.12.0").majorVersion());
        assertEquals(12, new LibraryInfo("com.squareup.okhttp3", "okhttp", "4.12.0").minorVersion());
        assertEquals(5, new LibraryInfo("com.squareup.okhttp3", "okhttp", "5.0.0-alpha.14").majorVersion());
        assertEquals(0, new LibraryInfo("com.squareup.okhttp3", "okhttp", "5.0.0-alpha.14").minorVersion());
        assertEquals(2, new LibraryInfo("androidx.navigation", "navigation-runtime", "2.7.7").majorVersion());
        assertEquals(7, new LibraryInfo("androidx.navigation", "navigation-runtime", "2.7.7").minorVersion());
        assertEquals(10, new LibraryInfo("androidx.navigation", "navigation-runtime", "2.10.0-beta01").minorVersion());
        assertEquals(7, new LibraryInfo("androidx.navigation", "navigation-runtime", "2.7-SNAPSHOT").minorVersion());
        assertEquals(-1, new LibraryInfo("androidx.navigation", "navigation-runtime", "2").minorVersion());
        assertEquals(-1, new LibraryInfo("androidx.navigation", "navigation-runtime", "2.").minorVersion());
        assertEquals(-1, new LibraryInfo("androidx.navigation", "navigation-runtime", "2.beta").minorVersion());
        assertEquals(-1, new LibraryInfo("androidx.navigation", "navigation-runtime", "2-alpha.7").minorVersion());
        assertEquals(-1, new LibraryInfo("com.example", "weird", "SNAPSHOT").majorVersion());
        assertEquals(-1, new LibraryInfo("com.example", "weird", "SNAPSHOT").minorVersion());
        assertFalse(LionscopePackages.isOwnSdkClass("io.github.risyadul.lionscope.sample.App"));
        assertTrue(LionscopePackages.isOwnSdkClass("io.github.risyadul.lionscope.internal.LionscopeLibraries"));
    }

    private File writeFakeJar(String name, String... entries) throws IOException {
        Path jar = tmp.newFile(name).toPath();
        try (ZipOutputStream zos = new ZipOutputStream(Files.newOutputStream(jar))) {
            for (String entry : entries) {
                zos.putNextEntry(new ZipEntry(entry));
                zos.write(new byte[] {(byte) 0xCA, (byte) 0xFE, (byte) 0xBA, (byte) 0xBE});
                zos.closeEntry();
            }
        }
        return jar.toFile();
    }
}
