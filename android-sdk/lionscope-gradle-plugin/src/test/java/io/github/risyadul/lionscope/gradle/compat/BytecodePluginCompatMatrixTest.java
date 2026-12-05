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
 * Full 14-row bytecode-plugin compatibility matrix: each of Firebase Performance, Sentry, Hilt,
 * kotlinx-serialization + Parcelize, JaCoCo, and New Relic APM alone and all together, in both apply orders.
 */
@RunWith(Parameterized.class)
public class BytecodePluginCompatMatrixTest {

    @ClassRule
    public static TemporaryFolder sharedRepos = new TemporaryFolder();

    private static CompatHarness harness;

    @Rule
    public TemporaryFolder projectTmp = new TemporaryFolder();

    private final CompatScenario scenario;

    public BytecodePluginCompatMatrixTest(CompatScenario scenario) {
        this.scenario = scenario;
    }

    @Parameterized.Parameters(name = "{0}")
    public static Collection<Object[]> scenarios() {
        List<CompatScenario> matrix = CompatScenario.fullMatrix();
        return matrix.stream().map(s -> new Object[] {s}).toList();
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
