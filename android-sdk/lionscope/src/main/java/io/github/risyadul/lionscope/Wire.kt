package io.github.risyadul.lionscope

// Mirrors protocol/src/wire.ts, section "In-app SDK ↔ server (device gateway)".

/** Highest device protocol version this SDK speaks, sent in `hello`; the server answers min(sdk, server). */
internal const val DEVICE_PROTOCOL_VERSION = 16
internal const val MIN_DEVICE_PROTOCOL_VERSION = 1
/** First version with `stall` / `strictmode` (SDK → server) and `config` (server → SDK). */
internal const val DEVICE_PROTOCOL_V2 = 2
/** First version with `inflate` / `viewtree` (SDK → server) and `config.inflateTracking`. */
internal const val DEVICE_PROTOCOL_V3 = 3
/** First version with `inspect` (server → SDK) and `inspectBegin` / `inspectNodes` / `inspectError`. */
internal const val DEVICE_PROTOCOL_V4 = 4
/** First version with `welcome.mode`: `inspect` links run only screens, heartbeat and the Inspector. */
internal const val DEVICE_PROTOCOL_V5 = 5
/**
 * First version with Compose in Inspector snapshots (composables under AndroidComposeView, `composable`,
 * `composition`, `destination`) and `screen.kind` `destination`, on session and inspect links alike.
 */
internal const val DEVICE_PROTOCOL_V6 = 6
/**
 * First version with the network inspector (session links only): `httpRequest` / `httpResponse` / `mocksApplied`
 * (SDK → server) and `mocks` / `mock` (server → SDK).
 */
internal const val DEVICE_PROTOCOL_V7 = 7
/**
 * v7 link proof (protocol/src/wire.ts, `LINK_KEY_RECEIVER`): the server hands a [LINK_KEY_BYTES] key to
 * [LinkKeyReceiver] over adb, and its welcome carries hex(HMAC-SHA256(key, `<nonce>:<protocolVersion>:<mode>`)) over
 * the hello's [LINK_NONCE_BYTES] nonce. Network capture and mocks, and (v8) live view edits, need a matching proof;
 * nothing else does.
 */
internal const val LINK_KEY_BYTES = 32
internal const val LINK_NONCE_BYTES = 16
/**
 * First version with live view edits: `view` on Inspector View nodes, `inspectBegin.liveEdits`, `setViewProperty` /
 * `revertViewProperties` (server → SDK) and `viewPropertyResult`.
 */
internal const val DEVICE_PROTOCOL_V8 = 8
/** First version with stall origins: `stall.outerFrames` / `rx` / `coroutine` and `config.rxTracking`. */
internal const val DEVICE_PROTOCOL_V9 = 9
/**
 * First version with saved-state reports (`savedState` with its `instanceId`, and `liveActivities`, session links only)
 * and `config.savedStateTracking`.
 */
internal const val DEVICE_PROTOCOL_V10 = 10
/**
 * First version with the storage inspector (session links with the link proof only): `storageList` / `storageRead` /
 * `storageWrite` (server → SDK), their `storage*Result` answers, and `config.storageConsent`.
 */
internal const val DEVICE_PROTOCOL_V11 = 11
/** Original Storage values and atomic row edits, including primary keys. */
internal const val DEVICE_PROTOCOL_V12 = 12
internal const val DEVICE_PROTOCOL_V13 = 13
/** Original Network values and lossless request capture metadata. */
internal const val DEVICE_PROTOCOL_V14 = 14
/** App startup milestones and phase breakdown (`appStartup`, session links only). */
internal const val DEVICE_PROTOCOL_V15 = 15
/**
 * Per-screen timelines and library labels (ADR 0005): `spans`, `methodStats` (with `truncated` and optional
 * `calls`, `probeNsPerCall`, `untracked`), `screen.visit` / `screen.monoNs`, clock `anchor` on `hello`, `heartbeat`
 * and `spans`, `httpRequest.lib` / `httpRequest.startup`, storage `lib` / `auto` / `untracked` with 32-database cap
 * (16 below v16), and `library` table read-only reason (`unsupported:library` below v16).
 */
internal const val DEVICE_PROTOCOL_V16 = 16
/** Failure messages were capped at 160 chars after redaction on legacy Network links. */
internal const val MAX_HTTP_LEGACY_FAILURE_CHARS = 160
/** Which lifecycle point saw the complete bundle: `onActivityPostSaveInstanceState` (API 29+), or a main-thread post. */
internal enum class SavedStateHook(val wire: String) {
    POST_SAVE("post_save"),
    POSTED("posted"),
}

/** A `liveActivities` list names at most this many Activity objects (the newest); more are flagged `truncated`. */
internal const val MAX_LIVE_ACTIVITIES = 64
/** `liveActivities` lists go out at most this often (the last change is always sent, this much later at most). */
internal const val LIVE_ACTIVITIES_MIN_INTERVAL_MS = 250L

/** `savedState.entries` lists at most this many keys, largest first. */
internal const val MAX_SAVED_STATE_ENTRIES = 30
/** `savedState` entry paths are at most this deep (keys from the Activity's bundle down). */
internal const val MAX_SAVED_STATE_DEPTH = 12
internal const val DEVICE_LINK_PORT = 8700
internal const val MAX_DEVICE_LINE_BYTES = 64 * 1024
/** Max bytes of one `httpRequest` / `httpResponse` line on a v7 link; every other line keeps [MAX_DEVICE_LINE_BYTES]. */
internal const val MAX_HTTP_LINE_BYTES = 256 * 1024
/** Max bytes of one server → SDK line (a `mock` with a 256 KB body in base64); longer lines are skipped. */
internal const val MAX_GATEWAY_LINE_BYTES = 512 * 1024
internal const val MAX_SDK_FRAMES_PER_BATCH = 256
/** Max frames per captured stack (innermost first); longer stacks are cut and flagged `truncated`. */
internal const val MAX_STACK_FRAMES = 64
/** `stall.outerFrames` keeps at most this many of a cut stack's outermost frames (v9). */
internal const val MAX_OUTER_FRAMES = 16
/** `stall.rx.subscribedAt` keeps at most this many frames of the subscribe call's stack (v9). */
internal const val MAX_RX_SITE_FRAMES = 8
/** `stall.rx.task` / `consumer` class names and `stall.coroutine` at most (v9). */
internal const val MAX_ORIGIN_TEXT_LENGTH = 200
/** `viewtree.deepestPath` keeps at most this many nodes (cut at the root end). */
internal const val MAX_VIEW_PATH_NODES = 64
/** `viewtree.topClasses` lists at most this many classes. */
internal const val MAX_VIEW_TREE_CLASSES = 10
/** Max serialized bytes of one `inspectNodes` line. */
internal const val MAX_INSPECT_CHUNK_BYTES = 32 * 1024
/** An Inspector snapshot keeps at most this many nodes (the deepest are dropped first). */
internal const val MAX_INSPECTOR_NODES = 5000
/** The server fails an answer (`inspectBegin` and its chunks) larger than this (`too_large`). */
internal const val MAX_INSPECT_ANSWER_BYTES = 8 * 1024 * 1024
/** The server accepts at most this many windows per snapshot. */
internal const val MAX_INSPECTOR_WINDOWS = 32
/** Live edits (one per view and property) an app process keeps at most; a further one is refused (`limit`). */
internal const val MAX_LIVE_EDITS = 256

/** Allowed watchdog thresholds; `config` values outside this set snap to the nearest one. */
internal val STALL_THRESHOLDS_MS = longArrayOf(100, 150, 250, 500, 1000)

internal enum class ScreenKind(val wire: String) {
    ACTIVITY("activity"),
    FRAGMENT("fragment"),
    DIALOG("dialog"),

    /** A navigation-compose destination (v6; sent as `fragment` to older servers). */
    DESTINATION("destination"),
}

internal data class ScreenRef(val name: String, val className: String, val kind: ScreenKind)

/** One FrameMetrics frame, durations in ms. */
internal class SdkFrame(
    val ts: Long,
    val totalMs: Double,
    val inputMs: Double,
    val animationMs: Double,
    val layoutMs: Double,
    val drawMs: Double,
    val syncMs: Double,
    val commandMs: Double,
    val swapMs: Double,
    val delayMs: Double,
    val gpuMs: Double?,
    val deadlineMs: Double?,
    val firstDraw: Boolean,
)

/**
 * Per-session options pushed by the server in `config`; [DEFAULT] until the first one arrives. [inflateTracking] is
 * v3 (a v2 server never sends it: on), [rxTracking] v9 (only used on v9 links, where the server sends it),
 * [savedStateTracking] v10 (likewise).
 */
internal data class SdkOptions(
    val stallThresholdMs: Long,
    val strictMode: Boolean,
    val inflateTracking: Boolean = true,
    val rxTracking: Boolean = true,
    val savedStateTracking: Boolean = true,
    /** v11: what the server lets the storage inspector do; [StorageConsent.OFF] unless a config names another. */
    val storageConsent: StorageConsent = StorageConsent.OFF,
) {
    companion object {
        val DEFAULT = SdkOptions(stallThresholdMs = 150, strictMode = false, inflateTracking = true, rxTracking = true)
    }
}

/**
 * What the SDK's RxJava hooks saw for a stall (v9 `stall.rx`): the Rx task's class, the chain's final consumer class
 * (null when not found) and the subscribe call's frames (empty when not captured).
 */
internal class RxOrigin(val task: String, val consumer: String?, val subscribedAt: List<StackFrame>)

internal enum class StrictModePolicy(val wire: String) {
    THREAD("thread"),
    VM("vm"),
}

/** One `StackTraceElement` as sent: [line] is null when unknown, -2 for native methods. */
internal data class StackFrame(
    val className: String,
    val method: String,
    val file: String?,
    val line: Int?,
    val inApp: Boolean,
)

/** One step of a view tree's deepest path: simple class name and id entry name (null without an id). */
internal data class ViewPathNode(val className: String, val id: String?)

internal data class ClassCount(val className: String, val count: Int)

/** [left, top, right, bottom] in screen pixels (or a padding / margin per side). */
internal data class PixelRect(val left: Int, val top: Int, val right: Int, val bottom: Int)

internal data class InspectorDisplay(val width: Int, val height: Int, val rotation: Int)

/** [type] is `WindowManager.LayoutParams.type`, null when unknown. */
internal data class InspectorWindow(val id: Int, val type: Int?, val bounds: PixelRect)

/** The XML layout entry name and the line where the view's start tag ends. */
internal data class ViewSource(val layout: String, val line: Int)

/**
 * Where a composable was called: the Kotlin file name and 1-based line, each null when the compiler recorded none;
 * [draws]: whether its own layout nodes paint anything (not its children), null when unknown.
 */
internal data class ComposableSource(val file: String?, val line: Int?, val draws: Boolean? = null)

/**
 * Whether an AndroidComposeView's composition was read (v6): [READ] its composables are its children; [DISABLED] it
 * was composed before Lionscope enabled Compose inspection (installed late, or the app opted out); [NO_SOURCE] it
 * has no source information (compiled without it); [FAILED] reading it threw.
 */
internal enum class CompositionStatus(val wire: String) {
    READ("read"),
    DISABLED("disabled"),
    NO_SOURCE("no_source"),
    FAILED("failed"),
}

internal enum class ViewVisibility(val wire: String) {
    VISIBLE("visible"),
    INVISIBLE("invisible"),
    GONE("gone"),
}

/**
 * One view or composable of an Inspector snapshot; see `InspectorNode` in protocol/src/wire.ts. Text is cleaned when
 * encoded. A composable has [composable] set, its name as [className], its testTag as [resourceId] and no alpha,
 * padding or layout params; [composition] is only set on AndroidComposeView nodes, [destination] only on composables.
 */
internal data class InspectorNode(
    val id: Int,
    val parent: Int?,
    val window: Int,
    val className: String,
    val resourceId: String?,
    val text: String?,
    val contentDescription: String?,
    val bounds: PixelRect,
    val visibleBounds: PixelRect?,
    val visibility: ViewVisibility,
    val alpha: Double?,
    val enabled: Boolean,
    val clickable: Boolean,
    val focused: Boolean,
    val selected: Boolean,
    val checked: Boolean?,
    val padding: PixelRect?,
    val margin: PixelRect?,
    val layoutWidth: String?,
    val layoutHeight: String?,
    val source: ViewSource?,
    val fragment: String?,
    val activity: String?,
    val composable: ComposableSource? = null,
    val composition: CompositionStatus? = null,
    val destination: String? = null,
    val view: ViewState? = null,
)

/** One live-editable View property, as named on the wire (`VIEW_PROPERTIES` in protocol/src/wire.ts, same order). */
internal enum class ViewProperty(val wire: String) {
    VISIBILITY("visibility"),
    ALPHA("alpha"),
    ENABLED("enabled"),
    PADDING_LEFT("paddingLeft"),
    PADDING_TOP("paddingTop"),
    PADDING_RIGHT("paddingRight"),
    PADDING_BOTTOM("paddingBottom"),
    MARGIN_LEFT("marginLeft"),
    MARGIN_TOP("marginTop"),
    MARGIN_RIGHT("marginRight"),
    MARGIN_BOTTOM("marginBottom"),
    LAYOUT_WIDTH("layoutWidth"),
    LAYOUT_HEIGHT("layoutHeight"),
    TRANSLATION_X("translationX"),
    TRANSLATION_Y("translationY"),
    ELEVATION("elevation"),
    BACKGROUND_COLOR("backgroundColor"),
    TEXT("text"),
    TEXT_SIZE("textSize"),
    TEXT_COLOR("textColor"),
    ;

    companion object {
        val PADDING = listOf(PADDING_LEFT, PADDING_TOP, PADDING_RIGHT, PADDING_BOTTOM)
        val MARGIN = listOf(MARGIN_LEFT, MARGIN_TOP, MARGIN_RIGHT, MARGIN_BOTTOM)

        fun of(wire: String): ViewProperty? = values().firstOrNull { it.wire == wire }

        /** A revert's `property`: one property, or the four sides of `padding` / `margin`; null when unknown. */
        fun group(wire: String): List<ViewProperty>? = when (wire) {
            "padding" -> PADDING
            "margin" -> MARGIN
            else -> of(wire)?.let(::listOf)
        }
    }
}

/**
 * What editing a View live needs (v8; `ViewState` in protocol/src/wire.ts): its [key], the values the snapshot has no
 * other field for (px; colors as ARGB ints), and the properties [edited] live and in effect. [textSize] (sp) and
 * [textColor] are null unless it is a TextView.
 */
internal data class ViewState(
    val key: Int,
    val translationX: Double,
    val translationY: Double,
    val elevation: Double,
    val backgroundColor: Int?,
    val textSize: Double?,
    val textColor: Int?,
    val password: Boolean,
    val edited: List<ViewProperty> = emptyList(),
)

/**
 * Why a live edit was refused: [STALE] no view with that key in the latest capture (or it is no longer attached);
 * [UNSUPPORTED] the property does not apply to the view; [PASSWORD] the text of a password field; [INVALID] a value out
 * of bounds; [LIMIT] [MAX_LIVE_EDITS] are in effect; [FAILED] the setter threw; [DISABLED] no editor in this process;
 * [BUSY] the request came in a flood and was not applied; [UNAUTHENTICATED] the link is not server-verified.
 */
internal enum class EditError(val wire: String) {
    STALE("stale"),
    UNSUPPORTED("unsupported"),
    PASSWORD("password"),
    INVALID("invalid"),
    LIMIT("limit"),
    FAILED("failed"),
    DISABLED("disabled"),

    /** Too many requests at once (more than any server that rate-limits its edits sends): nothing was done. */
    BUSY("busy"),

    /** The link has no link proof ([LinkPort.isServerVerified]): whoever listens on 8700 may not be the server. */
    UNAUTHENTICATED("unauthenticated"),
}

/**
 * Why an `inspect` got no snapshot: [BACKGROUND] no Activity of the app is started; [NO_WINDOW] none of its windows is
 * on screen; [DISABLED] the Inspector could not be set up when the SDK was installed (every request still gets this
 * answer, so the server falls back to uiautomator at once); [FAILED] the capture (or its encoding) threw.
 */
internal enum class InspectError(val wire: String) {
    BACKGROUND("background"),
    NO_WINDOW("no_window"),
    DISABLED("disabled"),
    FAILED("failed"),
}

// Network (0.7.0), mirrors protocol/src/wire.ts, section "Network (0.7.0)".

/** What replaces a redacted header value, query parameter value or form field value. */
internal const val HTTP_REDACTED = "‹redacted›"
/** Max UTF-8 bytes of a captured body's text (and of the raw bytes kept for it); longer bodies are cut. */
internal const val MAX_HTTP_BODY_BYTES = 64 * 1024
internal const val MAX_HTTP_URL_CHARS = 4096
internal const val MAX_HTTP_METHOD_CHARS = 16
/** Headers per request or response side; the SDK keeps the first ones that fit [MAX_HTTP_HEADER_BYTES]. */
internal const val MAX_HTTP_HEADERS = 64
internal const val MAX_HTTP_HEADER_NAME_CHARS = 256
internal const val MAX_HTTP_HEADER_VALUE_CHARS = 4096
/** UTF-8 bytes of all header names and values of one side. */
internal const val MAX_HTTP_HEADER_BYTES = 16 * 1024
internal const val MAX_HTTP_CONTENT_TYPE_CHARS = 256
internal const val MAX_HTTP_ERROR_CHARS = 256
/** Exchanges recorded per second at most (a token bucket with [HTTP_EXCHANGE_BURST]); the rest are counted. */
internal const val HTTP_EXCHANGES_PER_SECOND = 20
internal const val HTTP_EXCHANGE_BURST = 50
/** `httpRequest.dropped` at most. */
internal const val MAX_HTTP_DROPPED = 1_000_000
/** `headersMs` / `durationMs` at most (the server's MAX_SDK_DURATION_MS). */
internal const val MAX_HTTP_DURATION_MS = 3_600_000.0
internal const val MAX_NETWORK_MOCKS = 32
/** A rule with a longer url, or a glob with more `*`, never matches (the server never sends one). */
internal const val MAX_MOCK_URL_CHARS = 2048
internal const val MAX_MOCK_GLOB_STARS = 8
internal const val MAX_MOCK_DELAY_MS = 30_000

/**
 * Why a body's text was not captured: [TYPE] not a text type, [STREAMING] SSE / WebSocket upgrade / duplex,
 * [ENCODING] a Content-Encoding the SDK can't decode, [ONE_SHOT] a request body that can be written only once,
 * [ERROR] reading it for the capture failed (the app's call was unaffected).
 */
internal enum class HttpBodyOmission(val wire: String) {
    TYPE("type"),
    STREAMING("streaming"),
    ENCODING("encoding"),
    ONE_SHOT("one_shot"),
    ERROR("error"),
}

/** A body as sent (`HttpBody`): [size] in bytes as the app sent or read it, null when unknown. */
internal data class HttpBody(
    val size: Long?,
    val contentType: String?,
    val text: String?,
    val truncated: Boolean,
    val omitted: HttpBodyOmission?,
)

internal enum class HttpFailureKind(val wire: String) {
    TIMEOUT("timeout"),
    CONNECTION("connection"),
    CANCELED("canceled"),
    IO("io"),
}

/** Why an exchange failed; [message] is `SimpleClassName: message`, cleaned when encoded. */
internal data class HttpFailure(val kind: HttpFailureKind, val message: String?)

internal enum class MockMatch(val wire: String) {
    EXACT("exact"),
    PREFIX("prefix"),
    GLOB("glob"),
}

internal enum class MockAction(val wire: String) {
    RESPOND("respond"),
    TIMEOUT("timeout"),
    CONNECTION_ERROR("connection_error"),
}

/**
 * One mock rule as the server sends it (`mock`): [method] null = any; [headers] in order; [body] the UTF-8 body
 * (respond only); [delayMs] clamped to 0..[MAX_MOCK_DELAY_MS]. Out of bounds ([MAX_MOCK_URL_CHARS],
 * [MAX_MOCK_GLOB_STARS]) it stays in its set but is not [matchable].
 */
internal class MockRule(
    val id: String,
    val method: String?,
    val match: MockMatch,
    val url: String,
    val action: MockAction,
    val status: Int,
    val headers: List<Pair<String, String>>,
    val body: ByteArray,
    val delayMs: Int,
) {
    val matchable: Boolean = url.length <= MAX_MOCK_URL_CHARS &&
        (match != MockMatch.GLOB || url.count { it == '*' } <= MAX_MOCK_GLOB_STARS)
}

// Storage inspector (v11), mirrors protocol/src/wire.ts, section "Storage inspector".

/** What the server's flags let this link do with storage (`config.storageConsent`); [OFF] until a v11 config says so. */
internal enum class StorageConsent(val wire: String) {
    OFF("off"),
    READ("read"),
    READ_WRITE("read_write"),
    ;

    companion object {
        fun of(wire: String?): StorageConsent = values().firstOrNull { it.wire == wire } ?: OFF
    }
}

/** Serialized UTF-8 bytes of one storage answer at most; rows / keys past it are left for the next page. */
internal const val MAX_STORAGE_REPLY_BYTES = 240 * 1024
/** UTF-16 code units of a String / TEXT, or bytes of a BLOB, sent per value; longer ones are cut (read-only). */
internal const val MAX_STORAGE_VALUE_UNITS = 16 * 1024
/** Time inside one database transaction (read or write), from when it was got. */
internal const val STORAGE_TX_BUDGET_MS = 250L
/** Time a prefs `commit()` gets before the answer says `persisted: "timeout"` (a final answer follows). */
internal const val STORAGE_COMMIT_BUDGET_MS = 1000L

/** The one NaN SharedPreferences stores (`Float.NaN`): `Float.equals` compares canonical bits. */
internal const val CANONICAL_FLOAT_NAN_BITS = 0x7fc00000L
internal const val DEFAULT_STORAGE_ROWS = 50
internal const val MAX_STORAGE_ROWS = 200
internal const val MAX_STORAGE_PAGES = 4
internal const val MAX_STORAGE_PREFS_FILES = 128
internal const val DEFAULT_STORAGE_KEYS = 500
internal const val MAX_STORAGE_KEYS = 500
internal const val MAX_STORAGE_TABLES = 256
internal const val MAX_STORAGE_COLUMNS = 256
/** Max databases listed on links below device protocol 16. */
internal const val MAX_STORAGE_DATABASES = 16
/** Max databases listed on device protocol 16 links. */
internal const val MAX_STORAGE_DATABASES_V16 = 32
internal const val MAX_STORAGE_SET_ELEMENTS = 500
internal const val MAX_STORAGE_NAME_CHARS = 1024
/** A cursor is an opaque token of the device ([StorageCursors]); a longer one is refused. */
internal const val MAX_STORAGE_CURSOR_CHARS = 64
/** Characters of one text field of a server → SDK storage line (the server sends lines of 60 KiB at most). */
internal const val MAX_STORAGE_REQUEST_FIELD_CHARS = 60 * 1024
/** Cursor tokens one link connection keeps at most (least recently used dropped first). */
internal const val MAX_STORAGE_CURSORS = 128
/** UTF-16 code units of a prefs key sent at most; a longer key is sent cut (`keyLength`), read-only. */
internal const val MAX_STORAGE_KEY_UNITS = MAX_STORAGE_NAME_CHARS
/** Storage writes: a burst, then this many per second (the server limits them the same way). */
internal const val STORAGE_WRITE_BURST = 10
internal const val STORAGE_WRITES_PER_SECOND = 5.0
/** Requests waiting for the storage worker at most; one more is answered `busy`. */
internal const val MAX_STORAGE_QUEUED = 8

// App Startup profiling (v15), mirrors protocol/src/wire.ts.

internal const val MAX_STARTUP_PHASES = 16
internal const val MAX_STARTUP_MILESTONES = 32
internal const val MAX_STARTUP_NAME_CHARS = 128
internal const val MAX_STARTUP_DURATION_MS = 120_000.0

internal enum class AppStartupType(val wire: String) {
    COLD("cold"),
    WARM("warm"),
    HOT("hot"),
    UNKNOWN("unknown"),
}

internal enum class AppStartupClassificationSource(val wire: String) {
    APPLICATION_START_INFO("application_start_info"),
    SDK_LIFECYCLE("sdk_lifecycle"),
}

internal enum class AppStartupPhaseKind(val wire: String) {
    PROCESS_INIT("process_init"),
    CONTENT_PROVIDERS("content_providers"),
    APPLICATION_ON_CREATE("application_on_create"),
    PROVIDERS_AND_APP("providers_and_app"),
    ACTIVITY_LAUNCH("activity_launch"),
    ACTIVITY_ON_CREATE("activity_on_create"),
    FIRST_FRAME("first_frame"),
    TO_FULLY_DRAWN("to_fully_drawn"),
}

internal data class AppStartupPhase(
    val kind: AppStartupPhaseKind,
    val startMs: Double,
    val durationMs: Double,
)

internal data class AppStartupMilestone(
    val name: String,
    val offsetMs: Double,
)

// Per-screen timelines & library labels (v16, ADR 0005), mirrors protocol/src/wire.ts.

internal const val MAX_SPANS_PER_BATCH = 512
internal const val MAX_SPAN_NAME_CHARS = 256
internal const val MAX_LIB_NAME_CHARS = 200
internal const val MAX_METHOD_STATS_ROWS = 200
internal const val MAX_METHOD_NAME_CHARS = 256
internal const val MAX_PROBE_NS_PER_CALL = 1_000_000.0

/** Back-to-back CLOCK_MONOTONIC ns and device wall-clock epoch ms reading for clock mapping. */
internal data class ClockAnchor(val monoNs: Long, val wallMs: Long)

internal enum class SpanKind(val wire: String) {
    API("api"),
    DB("db"),
    INFLATE("inflate"),
    LIFECYCLE("lifecycle"),
    MESSAGE("message"),
    TASK("task"),
    IMAGE("image"),
    COMPOSE("compose"),
    METHOD("method"),
    CUSTOM("custom"),
}

internal data class SpanRef(val http: Int? = null)

/**
 * One timed span on a v16 link. [threadId] is null for `"main"` or the positive Linux TID (`Process.myTid()`).
 * [startNs] and [durNs] are non-negative nanoseconds serialized as decimal strings.
 */
internal data class SdkSpan(
    val id: Int,
    val kind: SpanKind,
    val name: String,
    val threadId: Int? = null,
    val startNs: Long,
    val durNs: Long,
    val parent: Int? = null,
    val visit: Int? = null,
    val sectioned: Boolean = false,
    val startup: Boolean = false,
    val async: Boolean = false,
    val lib: String? = null,
    val ref: SpanRef? = null,
)

/** One inclusive aggregate row of a per-visit `methodStats` message (v16). */
internal data class MethodStatsRow(
    val lib: String,
    val method: String? = null,
    val count: Long,
    val totalNs: Long,
    val maxNs: Long,
)
