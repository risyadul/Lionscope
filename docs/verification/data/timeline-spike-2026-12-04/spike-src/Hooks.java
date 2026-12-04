package spike.probe;

import android.util.Log;
import java.io.IOException;
import java.net.Proxy;
import java.net.URL;
import java.net.URLConnection;
import java.util.List;
import java.util.concurrent.atomic.AtomicInteger;
import okhttp3.Interceptor;
import okhttp3.OkHttpClient;

public final class Hooks {
    public static final AtomicInteger clientsBuilt = new AtomicInteger();
    public static final AtomicInteger interceptorsAdded = new AtomicInteger();
    public static final AtomicInteger urlConnections = new AtomicInteger();

    private Hooks() {}

    /** Injected at the start of OkHttpClient(Builder): every client (build(), newBuilder().build(), OkHttpClient()) passes here. */
    public static void onOkHttpClient(OkHttpClient.Builder builder) {
        try {
            clientsBuilt.incrementAndGet();
            List<Interceptor> list = builder.interceptors();
            for (Interceptor i : list) if (i instanceof SpikeInterceptor) return; // manual add or newBuilder() copy
            list.add(SpikeInterceptor.INSTANCE);
            interceptorsAdded.incrementAndGet();
        } catch (Throwable t) {
            if (t instanceof VirtualMachineError) throw (VirtualMachineError) t;
            Log.w("SpikeHooks", "okhttp hook failed: " + t);
        }
    }

    public static URLConnection openConnection(URL url) throws IOException {
        URLConnection c = url.openConnection();
        urlConnections.incrementAndGet();
        return c;
    }

    public static URLConnection openConnection(URL url, Proxy proxy) throws IOException {
        URLConnection c = url.openConnection(proxy);
        urlConnections.incrementAndGet();
        return c;
    }
}
