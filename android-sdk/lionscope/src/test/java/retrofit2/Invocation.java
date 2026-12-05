package retrofit2;

import java.lang.reflect.Method;

/** Minimal test-only mirror of Retrofit 2's {@code retrofit2.Invocation} request tag for JVM unit tests. */
public final class Invocation {
    private final Method method;

    public Invocation(Method method) {
        this.method = method;
    }

    public Method method() {
        return method;
    }
}
