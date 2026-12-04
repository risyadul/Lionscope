package io.github.risyadul.lionscope.gradle;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

public class ManifestInspectorTest {

    @Rule
    public TemporaryFolder tmp = new TemporaryFolder();

    @Test
    public void detectsActiveStartupInitializer() throws Exception {
        Path manifest = writeManifest(
                """
                <?xml version="1.0" encoding="utf-8"?>
                <manifest xmlns:android="http://schemas.android.com/apk/res/android"
                    package="com.example.app">
                    <application>
                        <provider
                            android:name="androidx.startup.InitializationProvider"
                            android:authorities="com.example.app.androidx-startup"
                            android:exported="false">
                            <meta-data
                                android:name="io.github.risyadul.lionscope.LionscopeInitializer"
                                android:value="androidx.startup" />
                        </provider>
                    </application>
                </manifest>
                """);

        assertTrue(ManifestInspector.hasActiveStartupInitializer(manifest));
        assertTrue(ManifestInspector.hasAnyLionscopeInitializerEntry(manifest));
    }

    @Test
    public void detectsRemovedInitializationProvider() throws Exception {
        Path manifest = writeManifest(
                """
                <?xml version="1.0" encoding="utf-8"?>
                <manifest xmlns:android="http://schemas.android.com/apk/res/android"
                    xmlns:tools="http://schemas.android.com/tools"
                    package="com.example.app">
                    <application>
                        <provider
                            android:name="androidx.startup.InitializationProvider"
                            android:authorities="com.example.app.androidx-startup"
                            tools:node="remove" />
                    </application>
                </manifest>
                """);

        assertFalse(ManifestInspector.hasActiveStartupInitializer(manifest));
        assertFalse(ManifestInspector.hasAnyLionscopeInitializerEntry(manifest));
    }

    @Test
    public void detectsRemovedInitializerMetaData() throws Exception {
        Path manifest = writeManifest(
                """
                <?xml version="1.0" encoding="utf-8"?>
                <manifest xmlns:android="http://schemas.android.com/apk/res/android"
                    xmlns:tools="http://schemas.android.com/tools"
                    package="com.example.app">
                    <application>
                        <provider
                            android:name="androidx.startup.InitializationProvider"
                            android:authorities="com.example.app.androidx-startup"
                            android:exported="false">
                            <meta-data
                                android:name="io.github.risyadul.lionscope.LionscopeInitializer"
                                android:value="androidx.startup"
                                tools:node="remove" />
                        </provider>
                    </application>
                </manifest>
                """);

        assertFalse(ManifestInspector.hasActiveStartupInitializer(manifest));
        assertFalse(ManifestInspector.hasAnyLionscopeInitializerEntry(manifest));
    }

    @Test
    public void detectsPlantedInitializerOutsideProviderForReleaseCheck() throws Exception {
        Path manifest = writeManifest(
                """
                <?xml version="1.0" encoding="utf-8"?>
                <manifest xmlns:android="http://schemas.android.com/apk/res/android"
                    package="com.example.app">
                    <application>
                        <meta-data
                            android:name="io.github.risyadul.lionscope.LionscopeInitializer"
                            android:value="androidx.startup" />
                    </application>
                </manifest>
                """);

        assertFalse(ManifestInspector.hasActiveStartupInitializer(manifest));
        assertTrue(ManifestInspector.hasAnyLionscopeInitializerEntry(manifest));
    }

    private Path writeManifest(String xml) throws Exception {
        Path file = tmp.newFile("AndroidManifest.xml").toPath();
        Files.writeString(file, xml, StandardCharsets.UTF_8);
        return file;
    }
}
