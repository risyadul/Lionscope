package io.github.risyadul.lionscope.probe

/**
 * Resolved method label and library coordinate for a 32-bit `MethodIdHash` id.
 *
 * @property label human-readable method label (e.g. `com.example.shop.CatalogVm.load()V`).
 * @property lib owning library coordinate (e.g. `com.squareup.okhttp3:okhttp`) or app package; null when unknown.
 */
internal data class ResolvedMethod(
    val label: String,
    val lib: String? = null,
)

/**
 * Internal seam for resolving 32-bit method ids to human-readable labels and library coordinates on the recorder's
 * sender thread at encode time (never on the probe hot path).
 *
 * <p>[AssetMethodLabelResolver] supplies the plugin-packaged Android asset (`assets/lionscope/method-labels.tsv`,
 * DEFLATE-compressed in the APK by AGP) behind this seam. When no resolver is registered (or the asset is
 * missing/corrupt, or an id is absent),
 * the recorder falls back to [MethodLabelResolver.unresolvedMethodName] (`"#<signed-int>"`, matching the id field of
 * `M` rows in `method-labels.tsv`), [MethodLabelResolver.UNKNOWN_LIBRARY] (`"unknown"`) for `methodStats.rows[].lib`, and
 * omits `span.lib`.
 */
internal fun interface MethodLabelResolver {
    fun resolve(methodId: Int): ResolvedMethod?

    /** True when the backing method-label table was truncated under its entry or character budget. */
    fun isTruncated(): Boolean = false

    companion object {
        /** Matches `UNKNOWN_LIBRARY_LABEL` in `protocol/src/insights/screenSummary.ts`. */
        const val UNKNOWN_LIBRARY = "unknown"

        /** Deterministic fallback for unresolved 32-bit method ids, matching the id field of `M` rows in `method-labels.tsv`. */
        fun unresolvedMethodName(methodId: Int): String = "#$methodId"
    }
}
