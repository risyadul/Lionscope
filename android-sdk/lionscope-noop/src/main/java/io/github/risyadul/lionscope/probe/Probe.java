package io.github.risyadul.lionscope.probe;

/**
 * Release no-op ABI stub for build-time method probes.
 *
 * <p>Matches the public ABI of {@code io.github.risyadul.lionscope.probe.Probe} in the debug artifact so an
 * instrumented variant that resolves {@code lionscope-noop} by mistake degrades cleanly instead of failing
 * with {@code NoClassDefFoundError}.
 */
public final class Probe {

    /** Sentinel returned on entry when recording is off; exit discards spans carrying this start value. */
    public static final long OFF = Long.MIN_VALUE;

    private Probe() {}

    /** Precise-clock method entry stub. */
    public static long i() {
        return OFF;
    }

    /** Precise-clock method exit stub. */
    public static void o(long start, int id) {}

    /** Coarse-clock method entry stub. */
    public static long ci() {
        return OFF;
    }

    /** Coarse-clock method exit stub. */
    public static void co(long start, int id) {}
}
