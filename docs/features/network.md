# Network: requests and mocks

With the Lionscope Gradle plugin (`io.github.risyadul.lionscope`, unreleased) or with SDK 0.9.0+ and one line in the
app's `OkHttpClient`, the **Network** tab lists the app's HTTP requests during a profiling session: method, host and
path, status, duration and size, with failed, pending and mocked ones marked; filter by text, method and status class
(2xx … 5xx, failed). Select one for its overview, request and response headers, bodies (JSON pretty-printed) and timing
(waiting for the headers, then reading the body). The **Network** lane on the timeline shows each request as a bar from
start to end, coloured by status; click one to open it in the tab.

In **Live → Network**, choose **Hide mirror** for more room. Wide lists separate Host from Path.
The Library column shows the reported client coordinate when available. Select a request to inspect
its exchange, copy cURL or open **Mock this response**. **Escape** closes a method menu first, then
the mock editor. Empty workspaces keep setup instructions under **Help**.

<img width="363" alt="Network tab: the sample's requests with method, path, host, status and time, a failed one in red, two answered by a mock rule and marked Mocked, and the selected one's overview: URL, status, and the rule that mocked it" src="../images/dashboard-network.png">

**Automatic setup (Gradle plugin, unreleased).** Applying `io.github.risyadul.lionscope` in debug builds injects an
exit hook on `okhttp3.OkHttpClient.interceptors()` when OkHttp 4.x or 5.x is on the classpath, so apps no longer need
`Lionscope.okHttpInterceptor()` — including for clients built inside third-party SDKs, Retrofit, and Ktor's OkHttp
engine. On every call the hook strips any copied auto-interceptor (for example after
`client.newBuilder().addInterceptor(...)`) and appends it as the **last application interceptor** so it sees what the
app's interceptors send and mocked responses still flow back through them. With the Sentry Android Gradle plugin's
OkHttp instrumentation, Sentry adds `SentryOkHttpInterceptor` after the client's interceptors, so it runs after
Lionscope: recorded requests do not show Sentry's `sentry-trace`/`baggage` headers, and mocked calls never reach
Sentry. If a client already has `Lionscope.okHttpInterceptor()` in its `interceptors()` or `networkInterceptors()`,
the hook strips any copied auto-interceptor and adds nothing so the app's own placement wins and each request is
recorded once. Automatic capture records third-party SDK OkHttp traffic too; on negotiated device protocol 16 links
each request carries its `lib` label from the plugin's build-time library table (via Retrofit's `Invocation` tag or
the first non-infrastructure caller frame, or omitted for app-owned and unattributed async callers) and, while timeline
recording is active, emits a linked async `api` span (`METHOD /path`, without host, query string or bodies) with
`ref.http` pointing to the Network entry. Turn automatic OkHttp capture off with
`lionscope { network { okhttp.set(false) } }`; OkHttp 3.x is skipped automatically at build time.

**Manual setup (without the Gradle plugin).** Add `Lionscope.okHttpInterceptor()` to each `OkHttpClient`:

```kotlin
// Retrofit (OkHttp 4.x or 5.x): add it last, after the app's own interceptors
val client = OkHttpClient.Builder()
    .addInterceptor(authInterceptor)
    .addInterceptor(Lionscope.okHttpInterceptor())
    .build()
val retrofit = Retrofit.Builder().baseUrl("https://api.example.com/").client(client).build()

// Ktor on Android (OkHttp engine), in androidMain
val http = HttpClient(OkHttp) { engine { addInterceptor(Lionscope.okHttpInterceptor()) } }
```

The release build keeps the same line with `lionscope-noop`, whose interceptor just passes requests on. Lionscope
does not bring OkHttp; the app's own is used. Added last, the capture sees what the app's interceptors (auth,
logging) send, and mocked responses go back through them. Added with `addNetworkInterceptor` instead, it records
but never mocks.

**Automatic `HttpURLConnection` capture (Gradle plugin, unreleased).** With the `io.github.risyadul.lionscope`
Gradle plugin applied to debug builds, `URL.openConnection()`, `URL.openConnection(Proxy)` and `URL.openStream()`
call sites across the app and third-party libraries (including `kotlin.io` for `URL.readText()`) are rewritten to
`io.github.risyadul.lionscope.hooks.UrlHooks`. `openConnection` wraps `HttpURLConnection` and `HttpsURLConnection`
results in a delegating wrapper (preserving HTTPS-only methods such as `setSSLSocketFactory`,
`setHostnameVerifier` and `getCipherSuite`, plus fixed-length and chunked streaming modes), and `openStream` opens
a wrapped connection and returns its input stream. Non-HTTP URLs (`file:`, `jar:`, `content:`) pass through
untouched. Request and response streams are teed with the same 64 KB text-body cap, gzip decoding, original-value
/ legacy-redaction policy, and verified-session gate as OkHttp; on Protocol 16 links each exchange carries the
calling library's `lib` label and, while timeline recording is active, emits a linked async `api` span (`METHOD /path`,
without host, query string or bodies). For both OkHttp and `HttpURLConnection`, `api` spans capture the starting thread
(even when finalized on another thread), set `visit` only when started on the main thread, and omit `visit` on
background threads so the server attributes background `api` spans by monotonic interval (`during_visit` /
`approximate`, per ADR 0005) rather than marking them causal. Excluded hosts still emit metadata-only `api` spans
matching the Network listing; excluded packages emit neither HTTP exchanges nor `api` spans. The server and dashboard
prefer recorded `api` spans over wall-clock matching and keep the wall-clock fallback for older SDKs or unlinked
exchanges (including sub-1 ms calls such as zero-delay mocks or cache hits dropped by the 1 ms semantic span
threshold). Unclosed response streams finish when read to EOF,
when exact `Content-Length` bytes are read, when `disconnect()` is called, or when reclaimed; exchanges stay open
until stream close or `disconnect()` so late body reads after reading `responseCode`/headers are still captured.
For headers-only exchanges where no stream is ever opened: while the session is live, a lazily started daemon reaper
thread drains garbage-collected wrappers on its own (requiring no further `HttpURLConnection` activity), and any
still-reachable headers-only exchange finalizes automatically after a 15 s idle timeout with headers timing and a
body-not-captured marker (`text = null`; late reads opened within 15 s cancel the timeout and capture the full body,
while streams opened after 15 s pass through uncaptured). A 64-entry pending cap evicts idle exchanges before active
streams, and abandoned opened streams use their last-read timestamp rather than reap time. Session end clears any
remaining pending exchanges locally so `api` spans never leak, though exchanges still pending when the session stops
may not reach the server and appear as `lost`. Mocks apply to OkHttp requests only, not `HttpURLConnection`.

**Third-party traffic and exclusions.** Automatic capture includes third-party SDK HTTP(S) traffic. Configure
exclusions or per-call-site switches under `lionscope { network { ... } }`:

- `excludePackages("com.example.analytics")` skips `HttpURLConnection` call-site rewrites for classes under those
  package prefixes, and for OkHttp marks `OkHttpClient` instances constructed (`OkHttpClient.Builder.build()`,
  `new OkHttpClient()`, or `OkHttpClient` subclasses) inside those packages so `OkHttpHooks.interceptors()` leaves
  them unhooked (works identically for sync `execute()`, async `enqueue()`, and Retrofit when an excluded client is
  passed explicitly). Clients derived via `excludedClient.newBuilder().build()` stay excluded even when derived from
  app code; conversely, calling `appClient.newBuilder().build()` inside an excluded package marks the derived client
  excluded (stripping any copied auto-interceptor) while leaving `appClient` captured. Shared or DI-provided
  `OkHttpClient` instances built outside the excluded packages, and Retrofit's default client created internally by
  `Retrofit.Builder().build()` without `.client(...)`, are not excluded (use `excludeHosts` to silence bodies for
  those endpoints).
- `excludeHosts("telemetry.example.com", "*.metrics.example.org")` accepts host-only patterns (no scheme or port)
  and records matching exchanges for both `HttpURLConnection` and OkHttp as metadata only (method, URL, headers,
  status, timings, body sizes/types and errors) without body text: request bodies are omitted whenever the
  original request host matches (a 307/308 redirect from a non-excluded origin resends a request body already
  captured for that origin), and response bodies are omitted whenever the original, final, or (for OkHttp) any
  intermediate redirect hop matches.
- `httpUrlConnection.set(false)` (or individual `urlOpenConnection`, `urlOpenConnectionProxy`, `urlOpenStream`
  switches) turns off `HttpURLConnection` call-site rewriting for a build. When another bytecode APM plugin (such
  as Firebase Performance) runs ahead of Lionscope, Lionscope skips already-instrumented `URL.openConnection()`
  sites to avoid double-wrapping and lists the missed sites in `lionscopeReport<Variant>`.

**Startup network buffer (unreleased).** Requests made during cold start before a verified profiling session connects — from both OkHttp (automatic hook or manual `Lionscope.okHttpInterceptor()` once installed) and `HttpURLConnection` (`openConnection`, `openConnection(Proxy)`, `openStream`) — are buffered in app memory for up to **30 s** from process start (anchored via `Process.getStartUptimeMillis()` on API 24+, falling back to buffer start on API 23), capped at **256 exchanges** and **2 MiB** total (evicting oldest first and reporting the eviction count via `dropped` on the first flushed startup request), with text bodies capped at **64 KiB** each under the same body-type, gzip, and `excludePackages`/`excludeHosts` rules. Buffered exchanges are flushed with `startup: true` (and their `lib` label) **only** into the first **verified Protocol 16 profiling session** that connects within the 30 s window, keeping their pre-session timestamps in the Network listing (large buffers flush in paced chunks at ≤ 50 lines/s sharing headroom with live HTTP traffic under the gateway's 100 lines/s budget, in-flight startup exchanges deliver their response after their request on that live session, and the server links stored `api` spans to paced startup exchanges when they arrive). They are never sent to an unverified listener, an inspect-only link, or a pre-protocol-16 server, are dropped from memory when the 30 s window ends without a verified session, and are never replayed into later sessions. Mock rules cannot apply to startup requests because rules arrive with the session. Startup request and response bodies follow the **Network bodies** permission (ADR 0004) for AI agents just like live bodies.

**What it captures.** Live capture runs while a profiling session runs (not on the Inspector's session-free link, and not without a dashboard: once the 30 s startup window ends without a session, the OkHttp interceptor is a plain `chain.proceed` and `HttpURLConnection` passes through unwrapped), and only on a link the SDK has verified as the real server (see [Security model](../security.md); the dashboard says when it couldn't). Bodies of text types (JSON, XML, `text/*`, forms,
GraphQL), the first 64 KB of each; other bodies (images, multipart, protobuf, downloads) only by size and type.
Server-sent events and WebSocket upgrades are shown without their stream. A body the app sets
`Accept-Encoding: gzip` for itself is unzipped for display; Brotli and other encodings are flagged, not decoded.
The response body is never read by Lionscope: it copies what the app reads, so the app reads it exactly once and the
request ends (in the list) when the app finishes reading it. An error inside Lionscope never fails or changes the
app's call. At most 20 requests per second are recorded; the rest are counted.

**Original debug data.** With negotiated device protocol 14, Network keeps the original captured URLs,
headers (including Authorization, Cookie and Set-Cookie), request/response body text and failure messages.
No credential censoring is applied to this stream. Capture still requires an active profiling session and the
SDK link proof. Size, rate, text-type and streaming limits above still apply. An older SDK or server negotiating
protocol 13 or below retains its legacy credential redaction policy; update both and capture new requests.
Previously redacted data cannot be recovered.

**Copy cURL.** The selected request has a **Copy cURL** action. It copies a POSIX-shell command, including
captured authentication headers and body text, without executing it. Values are quoted as literal arguments;
`--data-raw` preserves a leading `@` as data. cURL supplies Content-Length/Transfer-Encoding framing itself;
other captured headers, including repeated and empty headers, are retained. The body’s Content-Type is added
when the interceptor’s header snapshot does not yet include it. Redirect following and retries are not enabled.
This replays the interceptor’s captured request, rather than reproducing TLS settings or headers added by later
interceptors, OkHttp’s cookie jar or transport. It does not refresh an expired token.

Copy is disabled with a visible reason for legacy captures, missing details, shortened URLs/headers, omitted or
truncated bodies, NUL bytes, compressed request bodies or a body whose bytes do not round-trip as UTF-8.
Decoded non-UTF-8 and compressed response text remains viewable. A complete request can be copied while its
response is still pending. The command targets macOS/Linux POSIX shells, not PowerShell or Windows cmd.
See the [cURL manual](https://curl.se/docs/manpage.html#--data-raw) for the command’s data and header syntax.

Requests stay in server memory only (the last 10 minutes, at most 5000 requests or 32 MB). Copying explicitly
puts the command and its credentials on the system clipboard. AI agents get original URLs, headers and timings;
body text follows the enabled-by-default Network bodies permission and client restrictions (see [Use with AI agents](../agents.md)). App data stays marked
as untrusted in tool results.

**Other redaction policies.** `search_logcat` still redacts log messages before matching or returning them;
the dashboard Logcat panel shows lines as logged. `get_crashes` still excludes other apps and redacts the
selected app’s crash lines. Network’s original-value policy does not change either policy.

**Mocks.** **Mock this response** on a request (or **New mock** in the Mocks list) opens the mock editor: a method
(or any), a URL pattern (**exact**, **prefix**, or a **glob** where `*` matches anything, `/` included; the query is
ignored unless the pattern has a `?`), and the answer: a response (status, headers, body up to 256 KB) or a failure
(**timeout** or **connection error**, which the app sees as an `IOException`), after an optional delay of up to
30 s. A mocked request never reaches the network. When several rules match, exact wins over prefix over glob, then
the longer pattern, then a rule for that method over one for any method, then the newest. Rules belong to the
running session: they are cleared when it stops. While any are on, the top bar says **N mocks active** in every view
(and whether the app has them yet); each mocked request is marked **Mocked**, and the app's logcat gets one
`Lionscope` line per mocked request. Up to 32 rules.

In the Inspector and Device views the Network tab is not shown, but requests keep being recorded and the mocks
indicator stays; click it to go back to the Mocks list. To try it, the sample app's **More → Open the network
demo** calls a small local API: `node android-sdk/sample/sample-api.mjs`, reached from an emulator at
`http://10.0.2.2:8745`.
