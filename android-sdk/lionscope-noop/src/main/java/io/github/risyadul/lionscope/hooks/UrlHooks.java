package io.github.risyadul.lionscope.hooks;

import java.io.IOException;
import java.io.InputStream;
import java.net.Proxy;
import java.net.URL;
import java.net.URLConnection;

/** Release no-op ABI stub for {@link URL} call-site hooks; delegates directly to the original method. */
public final class UrlHooks {

    private UrlHooks() {}

    /** Delegates directly to {@link URL#openConnection()}. */
    public static URLConnection openConnection(URL url) throws IOException {
        return url.openConnection();
    }

    /** Delegates directly to {@link URL#openConnection(Proxy)}. */
    public static URLConnection openConnection(URL url, Proxy proxy) throws IOException {
        return url.openConnection(proxy);
    }

    /** Delegates directly to {@link URL#openStream()}. */
    public static InputStream openStream(URL url) throws IOException {
        return url.openStream();
    }
}
