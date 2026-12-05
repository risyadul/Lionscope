package io.github.risyadul.lionscope.gradle;

import java.util.Collections;
import javax.inject.Inject;
import org.gradle.api.model.ObjectFactory;
import org.gradle.api.provider.Property;
import org.gradle.api.provider.SetProperty;

/**
 * Network auto-capture configuration under {@code lionscope { network { ... } }}.
 *
 * <p>{@link #getOkhttp()} controls automatic OkHttp capture through the {@code OkHttpClient.interceptors()}
 * exit hook, {@link #getHttpUrlConnection()} and its per-method switches control {@code HttpURLConnection}
 * call-site capture, and {@link #getExcludePackages()} / {@link #getExcludeHosts()} configure exclusions
 * across both clients.
 */
public abstract class NetworkOptions {

    private final Property<Boolean> okhttp;
    private final Property<Boolean> httpUrlConnection;
    private final Property<Boolean> urlOpenConnection;
    private final Property<Boolean> urlOpenConnectionProxy;
    private final Property<Boolean> urlOpenStream;
    private final SetProperty<String> excludePackages;
    private final SetProperty<String> excludeHosts;

    /**
     * Creates network options with default values enabled.
     *
     * @param objects Gradle object factory
     */
    @Inject
    public NetworkOptions(ObjectFactory objects) {
        this.okhttp = objects.property(Boolean.class).convention(true);
        this.httpUrlConnection = objects.property(Boolean.class).convention(true);
        this.urlOpenConnection = objects.property(Boolean.class).convention(true);
        this.urlOpenConnectionProxy = objects.property(Boolean.class).convention(true);
        this.urlOpenStream = objects.property(Boolean.class).convention(true);
        this.excludePackages = objects.setProperty(String.class).convention(Collections.emptySet());
        this.excludeHosts = objects.setProperty(String.class).convention(Collections.emptySet());
    }

    /**
     * Toggle for automatic OkHttp 4.x/5.x capture via the {@code OkHttpClient.interceptors()} exit hook.
     *
     * @return OkHttp capture toggle
     */
    public Property<Boolean> getOkhttp() {
        return okhttp;
    }

    /**
     * Master toggle for automatic {@code HttpURLConnection} call-site capture.
     *
     * @return HttpURLConnection capture toggle
     */
    public Property<Boolean> getHttpUrlConnection() {
        return httpUrlConnection;
    }

    /**
     * Switch for {@code URL.openConnection()} call-site capture.
     *
     * @return {@code URL.openConnection()} call-site switch
     */
    public Property<Boolean> getUrlOpenConnection() {
        return urlOpenConnection;
    }

    /**
     * Switch for {@code URL.openConnection(Proxy)} call-site capture.
     *
     * @return {@code URL.openConnection(Proxy)} call-site switch
     */
    public Property<Boolean> getUrlOpenConnectionProxy() {
        return urlOpenConnectionProxy;
    }

    /**
     * Switch for {@code URL.openStream()} call-site capture.
     *
     * @return {@code URL.openStream()} call-site switch
     */
    public Property<Boolean> getUrlOpenStream() {
        return urlOpenStream;
    }

    /**
     * Package prefixes excluded from automatic capture: skips {@code HttpURLConnection} call-site rewrites and
     * marks {@code OkHttpClient} instances constructed inside those packages (plus clients derived from them via
     * {@code newBuilder().build()}) so {@code OkHttpHooks.interceptors()} leaves them unhooked.
     *
     * @return excluded package prefixes
     */
    public SetProperty<String> getExcludePackages() {
        return excludePackages;
    }

    /**
     * Host-only patterns (exact or {@code *.domain}, without scheme or port) recorded as metadata only for both
     * {@code HttpURLConnection} and OkHttp (request bodies gated on the original host; response bodies omitted
     * across redirected hops).
     *
     * @return excluded host names
     */
    public SetProperty<String> getExcludeHosts() {
        return excludeHosts;
    }

    /**
     * Convenience helper to add package prefixes to {@link #getExcludePackages()}.
     *
     * @param packages package prefixes to exclude
     */
    public void excludePackages(String... packages) {
        for (String pkg : packages) {
            excludePackages.add(pkg);
        }
    }

    /**
     * Convenience helper to add host names to {@link #getExcludeHosts()}.
     *
     * @param hosts host names to exclude
     */
    public void excludeHosts(String... hosts) {
        for (String host : hosts) {
            excludeHosts.add(host);
        }
    }
}
