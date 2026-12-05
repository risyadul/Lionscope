package io.github.risyadul.lionscope.hooks;

import io.github.risyadul.lionscope.UrlConnectionCapture;
import java.io.IOException;
import java.io.InputStream;
import java.net.Proxy;
import java.net.URL;
import java.net.URLConnection;

/**
 * Runtime ABI target for {@link URL} call-site rewrites ({@code openConnection()}, {@code openConnection(Proxy)},
 * and {@code openStream()}).
 *
 * <p>Wraps {@code HttpURLConnection} and {@code HttpsURLConnection} results in a delegating capture wrapper while
 * leaving non-HTTP connections ({@code file:}, {@code jar:}, {@code content:}, ...) untouched. {@link #openStream(URL)}
 * opens a wrapped connection through {@link #openConnection(URL)} and returns its input stream so it is captured the
 * same way. Any SDK failure is contained and falls back to the original connection.
 */
public final class UrlHooks {

    private UrlHooks() {}

    /** Replaces {@code url.openConnection()} call sites. */
    public static URLConnection openConnection(URL url) throws IOException {
        URLConnection connection = url.openConnection();
        return wrapSafely(connection);
    }

    /** Replaces {@code url.openConnection(proxy)} call sites. */
    public static URLConnection openConnection(URL url, Proxy proxy) throws IOException {
        URLConnection connection = url.openConnection(proxy);
        return wrapSafely(connection);
    }

    /** Replaces {@code url.openStream()} call sites by opening a wrapped connection and returning its input stream. */
    public static InputStream openStream(URL url) throws IOException {
        URLConnection connection = openConnection(url);
        try {
            return connection.getInputStream();
        } catch (IOException | RuntimeException e) {
            UrlConnectionCapture.finishOnOpenStreamFailure(connection);
            throw e;
        }
    }

    private static URLConnection wrapSafely(URLConnection connection) {
        try {
            return UrlConnectionCapture.wrap(connection);
        } catch (VirtualMachineError e) {
            throw e;
        } catch (Throwable ignored) {
            return connection;
        }
    }
}
