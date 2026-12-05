package io.github.risyadul.lionscope.gradle.probes;

/**
 * Clock path selected for a class by Lionscope's method-probe pass (ADR 0005).
 */
public enum ProbeClock {
    /** Class is not probed. */
    NONE(null, null),
    /** Precise {@code System.nanoTime()} probe pair: {@code Probe.i()} / {@code Probe.o(long, int)}. */
    PRECISE("i", "o"),
    /** Coarse-clock probe pair: {@code Probe.ci()} / {@code Probe.co(long, int)}. */
    COARSE("ci", "co");

    private final String entryMethodName;
    private final String exitMethodName;

    ProbeClock(String entryMethodName, String exitMethodName) {
        this.entryMethodName = entryMethodName;
        this.exitMethodName = exitMethodName;
    }

    /**
     * Static entry method name on {@code io.github.risyadul.lionscope.probe.Probe} ({@code i} or {@code ci}),
     * or {@code null} for {@link #NONE}.
     *
     * @return entry method name or {@code null}
     */
    public String entryMethodName() {
        return entryMethodName;
    }

    /**
     * Static exit method name on {@code io.github.risyadul.lionscope.probe.Probe} ({@code o} or {@code co}),
     * or {@code null} for {@link #NONE}.
     *
     * @return exit method name or {@code null}
     */
    public String exitMethodName() {
        return exitMethodName;
    }
}
