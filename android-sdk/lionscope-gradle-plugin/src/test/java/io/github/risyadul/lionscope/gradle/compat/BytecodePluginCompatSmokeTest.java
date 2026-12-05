package io.github.risyadul.lionscope.gradle.compat;

import io.github.risyadul.lionscope.gradle.TestProjectBuilder;
import java.nio.file.Path;
import java.util.Collection;
import java.util.List;
import org.junit.BeforeClass;
import org.junit.ClassRule;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;
import org.junit.runner.RunWith;
import org.junit.runners.Parameterized;

/**
 * PR smoke subset of the bytecode-plugin compatibility harness: runs all six third-party plugin groups together
 * with {@code io.github.risyadul.lionscope} in both apply orders ({@code lionscope-first} and {@code other-first}).
 */
@RunWith(Parameterized.class)
public class BytecodePluginCompatSmokeTest {

    @ClassRule
    public static TemporaryFolder sharedRepos = new TemporaryFolder();

    private static CompatHarness harness;

    @Rule
    public TemporaryFolder projectTmp = new TemporaryFolder();

    private final CompatScenario scenario;

    public BytecodePluginCompatSmokeTest(CompatScenario scenario) {
        this.scenario = scenario;
    }

    @Parameterized.Parameters(name = "{0}")
    public static Collection<Object[]> scenarios() {
        List<CompatScenario> smoke = CompatScenario.smokeMatrix();
        return smoke.stream().map(s -> new Object[] {s}).toList();
    }

    @BeforeClass
    public static void setUpRepos() throws Exception {
        CompatVersions versions = CompatVersions.load();
        Path sdkRepo = sharedRepos.newFolder("sdk-repo").toPath();
        TestProjectBuilder.publishSyntheticSdkArtifacts(sdkRepo, CompatHarness.PLUGIN_VERSION);
        Path probeRepo = sharedRepos.newFolder("probe-repo").toPath();
        CompatVisitorRecorder.publishOrderProbePlugin(probeRepo);
        harness = new CompatHarness(versions, sdkRepo, probeRepo);
    }

    @Test
    public void buildsAndRecordsVisitorOrderCleanly() throws Exception {
        Path projectDir = projectTmp.newFolder(scenario.id()).toPath();
        harness.run(scenario, projectDir);
    }
}
