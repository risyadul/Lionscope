package io.github.risyadul.lionscope.gradle.compat;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.stream.Collectors;

/**
 * One row of the bytecode-plugin compatibility test matrix: a set of third-party plugins combined with
 * {@code io.github.risyadul.lionscope} in a specific {@link ApplyOrder}.
 *
 * <p>Later hook PRs can either attach checks to {@link CompatPluginSpec#hookChecks()} or add scenario rows
 * with extra {@link CompatHookCheck}s here.
 */
public final class CompatScenario {

    private final String id;
    private final String label;
    private final List<CompatPluginSpec> plugins;
    private final ApplyOrder applyOrder;
    private final List<CompatHookCheck> extraChecks;

    public CompatScenario(
            String id,
            String label,
            List<CompatPluginSpec> plugins,
            ApplyOrder applyOrder,
            List<CompatHookCheck> extraChecks) {
        this.id = id;
        this.label = label;
        this.plugins = Collections.unmodifiableList(new ArrayList<>(plugins));
        this.applyOrder = applyOrder;
        this.extraChecks = Collections.unmodifiableList(new ArrayList<>(extraChecks));
    }

    public String id() {
        return id;
    }

    public String label() {
        return label;
    }

    public List<CompatPluginSpec> plugins() {
        return plugins;
    }

    public ApplyOrder applyOrder() {
        return applyOrder;
    }

    public boolean isCombined() {
        return plugins.size() > 1;
    }

    public List<CompatHookCheck> allHookChecks() {
        List<CompatHookCheck> checks = new ArrayList<>();
        for (CompatPluginSpec spec : plugins) {
            checks.addAll(spec.hookChecks());
        }
        checks.addAll(extraChecks);
        return checks;
    }

    /** Full 14-row matrix: each of the 6 plugin groups alone (both apply orders) + all 6 together (both apply orders). */
    public static List<CompatScenario> fullMatrix() {
        List<CompatScenario> rows = new ArrayList<>();
        for (CompatPluginSpec spec : CompatPluginSpec.values()) {
            for (ApplyOrder order : ApplyOrder.values()) {
                rows.add(forSinglePlugin(spec, order));
            }
        }
        rows.addAll(smokeMatrix());
        return Collections.unmodifiableList(rows);
    }

    /** PR smoke subset: all 6 plugin groups together in both apply orders. */
    public static List<CompatScenario> smokeMatrix() {
        List<CompatPluginSpec> all = Arrays.asList(CompatPluginSpec.values());
        return List.of(
                new CompatScenario(
                        "all-together-" + ApplyOrder.LIONSCOPE_FIRST.id(),
                        "All 6 plugins together (" + ApplyOrder.LIONSCOPE_FIRST.id() + ")",
                        all,
                        ApplyOrder.LIONSCOPE_FIRST,
                        List.of()),
                new CompatScenario(
                        "all-together-" + ApplyOrder.OTHER_FIRST.id(),
                        "All 6 plugins together (" + ApplyOrder.OTHER_FIRST.id() + ")",
                        all,
                        ApplyOrder.OTHER_FIRST,
                        List.of()));
    }

    public static CompatScenario forSinglePlugin(CompatPluginSpec spec, ApplyOrder order, CompatHookCheck... checks) {
        return new CompatScenario(
                spec.id() + "-" + order.id(),
                spec.displayName() + " (" + order.id() + ")",
                List.of(spec),
                order,
                Arrays.asList(checks));
    }

    public String pluginIdsSummary() {
        return plugins.stream().map(CompatPluginSpec::id).collect(Collectors.joining(", "));
    }

    @Override
    public String toString() {
        return label;
    }
}
