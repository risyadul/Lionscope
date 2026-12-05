package io.github.risyadul.lionscope.probe;

/** Package-private sink invoked by {@link Probe} when a method call reaches or exceeds its span threshold. */
interface MethodSpanSink {
    void recordMethodSpan(int methodId, long startNs, long durNs);
}
