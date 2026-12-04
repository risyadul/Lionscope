package io.github.risyadul.lionscope.gradle.compat;

import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;

/**
 * Publishes the test-only {@link LionscopeCompatOrderProbePlugin} into a temporary local Maven repository so
 * TestKit projects can apply it via standard {@code plugins { id(...) }} without any per-project {@code buildSrc}
 * compilation overhead.
 */
public final class CompatVisitorRecorder {

    public static final String GROUP = "io.github.risyadul.lionscope.compat";
    public static final String ARTIFACT = "order-probe-plugin";
    public static final String VERSION = "1.0.0";

    private static final Class<?>[] PLUGIN_CLASSES = {
        LionscopeCompatOrderProbePlugin.class,
        LionscopeOrderProbeVisitorFactory.class,
        LionscopeOrderProbeVisitorFactory.Params.class,
    };

    private CompatVisitorRecorder() {}

    public static void publishOrderProbePlugin(Path mavenRepoDir) throws IOException {
        Path pluginArtifactDir = mavenRepoDir.resolve(GROUP.replace('.', '/') + "/" + ARTIFACT + "/" + VERSION);
        Files.createDirectories(pluginArtifactDir);

        String pluginPom = """
                <?xml version="1.0" encoding="UTF-8"?>
                <project xmlns="http://maven.apache.org/POM/4.0.0">
                  <modelVersion>4.0.0</modelVersion>
                  <groupId>%s</groupId>
                  <artifactId>%s</artifactId>
                  <version>%s</version>
                </project>
                """.formatted(GROUP, ARTIFACT, VERSION);
        Files.writeString(
                pluginArtifactDir.resolve(ARTIFACT + "-" + VERSION + ".pom"),
                pluginPom,
                StandardCharsets.UTF_8);

        Path jarFile = pluginArtifactDir.resolve(ARTIFACT + "-" + VERSION + ".jar");
        try (ZipOutputStream zos = new ZipOutputStream(Files.newOutputStream(jarFile))) {
            zos.putNextEntry(new ZipEntry(
                    "META-INF/gradle-plugins/" + LionscopeCompatOrderProbePlugin.PLUGIN_ID + ".properties"));
            zos.write(("implementation-class=" + LionscopeCompatOrderProbePlugin.class.getName() + "\n")
                    .getBytes(StandardCharsets.UTF_8));
            zos.closeEntry();

            // Include main classes and any nested inner classes compiled alongside them.
            ClassLoader cl = LionscopeCompatOrderProbePlugin.class.getClassLoader();
            List<String> classEntries = new ArrayList<>();
            for (Class<?> cls : PLUGIN_CLASSES) {
                classEntries.add(cls.getName().replace('.', '/') + ".class");
            }
            classEntries.add(
                    LionscopeOrderProbeVisitorFactory.class.getName().replace('.', '/') + "$ObservingClassVisitor.class");
            classEntries.add(
                    LionscopeOrderProbeVisitorFactory.class.getName().replace('.', '/') + "$ObservingMethodVisitor.class");

            for (String resource : classEntries) {
                try (InputStream in = cl.getResourceAsStream(resource)) {
                    if (in == null) {
                        throw new IOException("Could not find compiled test class resource: " + resource);
                    }
                    zos.putNextEntry(new ZipEntry(resource));
                    zos.write(in.readAllBytes());
                    zos.closeEntry();
                }
            }
        }

        // Publish the Gradle plugin marker artifact so `plugins { id("...") version "..." }` resolves cleanly.
        String markerGroupPath = LionscopeCompatOrderProbePlugin.PLUGIN_ID.replace('.', '/');
        String markerArtifact = LionscopeCompatOrderProbePlugin.PLUGIN_ID + ".gradle.plugin";
        Path markerDir = mavenRepoDir.resolve(markerGroupPath + "/" + markerArtifact + "/" + VERSION);
        Files.createDirectories(markerDir);
        String markerPom = """
                <?xml version="1.0" encoding="UTF-8"?>
                <project xmlns="http://maven.apache.org/POM/4.0.0">
                  <modelVersion>4.0.0</modelVersion>
                  <groupId>%s</groupId>
                  <artifactId>%s</artifactId>
                  <version>%s</version>
                  <packaging>pom</packaging>
                  <dependencies>
                    <dependency>
                      <groupId>%s</groupId>
                      <artifactId>%s</artifactId>
                      <version>%s</version>
                    </dependency>
                  </dependencies>
                </project>
                """.formatted(
                LionscopeCompatOrderProbePlugin.PLUGIN_ID, markerArtifact, VERSION, GROUP, ARTIFACT, VERSION);
        Files.writeString(
                markerDir.resolve(markerArtifact + "-" + VERSION + ".pom"),
                markerPom,
                StandardCharsets.UTF_8);
    }

    public static List<String> readLinesIfExists(Path file) throws IOException {
        if (!Files.isRegularFile(file)) {
            return List.of();
        }
        List<String> result = new ArrayList<>();
        for (String line : Files.readAllLines(file, StandardCharsets.UTF_8)) {
            String trimmed = line.trim();
            if (!trimmed.isEmpty()) {
                result.add(trimmed);
            }
        }
        return result;
    }
}
