package io.github.risyadul.lionscope.hooks;

import java.io.IOException;
import java.io.InputStream;
import java.net.Proxy;
import java.net.URL;
import java.net.URLConnection;

/**
 * Runtime ABI target for {@link URL} call-site rewrites ({@code openConnection()}, {@code openConnection(Proxy)},
 * and {@code openStream()}).
 *
 * <p>Pass-through stub in the recorder ABI; delegating {@code HttpURLConnection} wrapping lands in #78 (where
 * {@link #openStream(URL)} will open a wrapped connection via {@code openConnection()} and return its input stream).
 */
public final class UrlHooks {

    private UrlHooks() {}

    /** Replaces {@code url.openConnection()} call sites. */
    public static URLConnection openConnection(URL url) throws IOException {
        return url.openConnection();
    }

    /** Replaces {@code url.openConnection(proxy)} call sites. */
    public static URLConnection openConnection(URL url, Proxy proxy) throws IOException {
        return url.openConnection(proxy);
    }

    /** Replaces {@code url.openStream()} call sites. */
    public static InputStream openStream(URL url) throws IOException {
        return url.openStream();
    }
}
