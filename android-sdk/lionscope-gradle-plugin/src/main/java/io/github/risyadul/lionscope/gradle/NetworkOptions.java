package io.github.risyadul.lionscope.gradle;

import java.util.Collections;
import javax.inject.Inject;
import org.gradle.api.model.ObjectFactory;
import org.gradle.api.provider.Property;
import org.gradle.api.provider.SetProperty;

/**
 * Network auto-capture configuration under {@code lionscope { network { ... } }}.
 *
 * <p>These options are declared by the plugin skeleton and have no bytecode effect yet; they take effect
 * once the OkHttp and {@code HttpURLConnection} instrumentation hooks are added in later issues.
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
     * Planned toggle for automatic OkHttp capture (takes effect in the OkHttp instrumentation issue).
     *
     * @return OkHttp capture toggle
     */
    public Property<Boolean> getOkhttp() {
        return okhttp;
    }

    /**
     * Planned master toggle for automatic {@code HttpURLConnection} call-site capture (takes effect in the
     * {@code HttpURLConnection} instrumentation issue).
     *
     * @return HttpURLConnection capture toggle
     */
    public Property<Boolean> getHttpUrlConnection() {
        return httpUrlConnection;
    }

    /**
     * Planned switch for {@code URL.openConnection()} call-site capture (takes effect in the
     * {@code HttpURLConnection} instrumentation issue).
     *
     * @return {@code URL.openConnection()} call-site switch
     */
    public Property<Boolean> getUrlOpenConnection() {
        return urlOpenConnection;
    }

    /**
     * Planned switch for {@code URL.openConnection(Proxy)} call-site capture (takes effect in the
     * {@code HttpURLConnection} instrumentation issue).
     *
     * @return {@code URL.openConnection(Proxy)} call-site switch
     */
    public Property<Boolean> getUrlOpenConnectionProxy() {
        return urlOpenConnectionProxy;
    }

    /**
     * Planned switch for {@code URL.openStream()} call-site capture (takes effect in the
     * {@code HttpURLConnection} instrumentation issue).
     *
     * @return {@code URL.openStream()} call-site switch
     */
    public Property<Boolean> getUrlOpenStream() {
        return urlOpenStream;
    }

    /**
     * Planned package prefixes whose network clients are excluded from automatic capture (takes effect in
     * the network instrumentation issues).
     *
     * @return excluded package prefixes
     */
    public SetProperty<String> getExcludePackages() {
        return excludePackages;
    }

    /**
     * Planned hosts excluded from request body capture and recorded as metadata only (takes effect in
     * the network instrumentation issues).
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
