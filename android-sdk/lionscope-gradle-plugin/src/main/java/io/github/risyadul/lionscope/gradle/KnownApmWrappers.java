package io.github.risyadul.lionscope.gradle;

import java.util.List;

/**
 * Registry of known third-party APM bytecode wrapper call sites that rewrite the same APIs Lionscope
 * targets (primarily {@code URL.openConnection}/{@code openStream} and {@code OkHttpClient}).
 *
 * <p>When another bytecode plugin runs ahead of Lionscope, Lionscope's call-site pass cannot see the
 * original platform call; {@link InstrumentationReportAnalyzer} detects calls to these wrappers in the
 * post-transform bytecode and lists them under missed call sites in the build report.
 */
public final class KnownApmWrappers {

    /** Metadata describing a known APM bytecode wrapper method. */
    public static final class WrapperSpec {
        private final String toolName;
        private final String ownPackagePrefix;
        private final String internalOwner;
        private final String methodName;
        private final String apiCategory;

        WrapperSpec(
                String toolName,
                String ownPackagePrefix,
                String internalOwner,
                String methodName,
                String apiCategory) {
            this.toolName = toolName;
            this.ownPackagePrefix = ownPackagePrefix;
            this.internalOwner = internalOwner;
            this.methodName = methodName;
            this.apiCategory = apiCategory;
        }

        /** @return APM tool display name */
        public String getToolName() {
            return toolName;
        }

        /** @return internal package prefix of the APM SDK itself */
        public String getOwnPackagePrefix() {
            return ownPackagePrefix;
        }

        /** @return JVM internal class name of the APM wrapper */
        public String getInternalOwner() {
            return internalOwner;
        }

        /** @return APM wrapper method name */
        public String getMethodName() {
            return methodName;
        }

        /** @return API category rewritten by this wrapper */
        public String getApiCategory() {
            return apiCategory;
        }

        /** @return dot-separated {@code owner.method} display string */
        public String displayTarget() {
            return internalOwner.replace('/', '.') + "." + methodName;
        }
    }

    private static final List<WrapperSpec> WRAPPERS = List.of(
            // Firebase Performance Monitoring
            new WrapperSpec(
                    "Firebase Performance",
                    "com/google/firebase/perf/",
                    "com/google/firebase/perf/network/FirebasePerfUrlConnection",
                    "openConnection",
                    "URL.openConnection"),
            new WrapperSpec(
                    "Firebase Performance",
                    "com/google/firebase/perf/",
                    "com/google/firebase/perf/network/FirebasePerfUrlConnection",
                    "openStream",
                    "URL.openStream"),
            new WrapperSpec(
                    "Firebase Performance",
                    "com/google/firebase/perf/",
                    "com/google/firebase/perf/network/FirebasePerfUrlConnection",
                    "getContent",
                    "URL.getContent"),
            new WrapperSpec(
                    "Firebase Performance",
                    "com/google/firebase/perf/",
                    "com/google/firebase/perf/network/FirebasePerfUrlConnection",
                    "instrument",
                    "URL.openConnection"),
            new WrapperSpec(
                    "Firebase Performance",
                    "com/google/firebase/perf/",
                    "com/google/firebase/perf/network/FirebasePerfOkHttpClient",
                    "execute",
                    "OkHttpClient"),
            new WrapperSpec(
                    "Firebase Performance",
                    "com/google/firebase/perf/",
                    "com/google/firebase/perf/network/FirebasePerfOkHttpClient",
                    "enqueue",
                    "OkHttpClient"),
            // New Relic Android Agent
            new WrapperSpec(
                    "New Relic",
                    "com/newrelic/agent/android/",
                    "com/newrelic/agent/android/instrumentation/URLConnectionInstrumentation",
                    "openConnection",
                    "URL.openConnection"),
            new WrapperSpec(
                    "New Relic",
                    "com/newrelic/agent/android/",
                    "com/newrelic/agent/android/instrumentation/URLConnectionInstrumentation",
                    "openConnectionWithProxy",
                    "URL.openConnection"),
            new WrapperSpec(
                    "New Relic",
                    "com/newrelic/agent/android/",
                    "com/newrelic/agent/android/instrumentation/okhttp3/OkHttp3Instrumentation",
                    "open",
                    "OkHttpClient"),
            new WrapperSpec(
                    "New Relic",
                    "com/newrelic/agent/android/",
                    "com/newrelic/agent/android/instrumentation/okhttp3/OkHttp3Instrumentation",
                    "build",
                    "OkHttpClient"),
            // Dynatrace Android Agent
            new WrapperSpec(
                    "Dynatrace",
                    "com/dynatrace/android/",
                    "com/dynatrace/android/callback/Callback",
                    "openConnection",
                    "URL.openConnection"),
            new WrapperSpec(
                    "Dynatrace",
                    "com/dynatrace/android/",
                    "com/dynatrace/android/callback/Callback",
                    "getInputStream",
                    "URL.openStream"),
            // AppDynamics EUM Agent
            new WrapperSpec(
                    "AppDynamics",
                    "com/appdynamics/eumagent/",
                    "com/appdynamics/eumagent/runtime/Instrumentation",
                    "openConnection",
                    "URL.openConnection"),
            new WrapperSpec(
                    "AppDynamics",
                    "com/appdynamics/eumagent/",
                    "com/appdynamics/eumagent/runtime/Instrumentation",
                    "openStream",
                    "URL.openStream"));

    private KnownApmWrappers() {}

    /**
     * Looks up a matching APM wrapper for the given call target, ignoring self-calls from inside that APM
     * SDK's own package.
     *
     * @param callerInternalName JVM internal name of the calling class
     * @param targetInternalOwner JVM internal name of the called class
     * @param targetMethodName called method name
     * @return matching {@link WrapperSpec}, or {@code null} if not a known APM wrapper call
     */
    public static WrapperSpec match(
            String callerInternalName, String targetInternalOwner, String targetMethodName) {
        for (WrapperSpec spec : WRAPPERS) {
            if (spec.internalOwner.equals(targetInternalOwner)
                    && spec.methodName.equals(targetMethodName)) {
                if (callerInternalName != null && callerInternalName.startsWith(spec.ownPackagePrefix)) {
                    return null;
                }
                return spec;
            }
        }
        return null;
    }

    /**
     * Returns {@code true} if {@code className} (dot or JVM internal slash notation) belongs to a known APM
     * SDK's own package, so Lionscope call-site hooks do not rewrite internal {@code URL.openConnection()} calls
     * inside an APM wrapper implementation.
     *
     * @param className fully qualified class name in dot or internal slash notation
     * @return {@code true} if the class belongs to a known APM SDK package
     */
    public static boolean isOwnApmPackage(String className) {
        if (className == null || className.isEmpty()) {
            return false;
        }
        String internal = className.indexOf('.') >= 0 ? className.replace('.', '/') : className;
        for (WrapperSpec spec : WRAPPERS) {
            if (internal.startsWith(spec.ownPackagePrefix)) {
                return true;
            }
        }
        return false;
    }
}
