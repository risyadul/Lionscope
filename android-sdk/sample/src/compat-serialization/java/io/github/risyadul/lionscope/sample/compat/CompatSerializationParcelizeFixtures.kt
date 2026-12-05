package io.github.risyadul.lionscope.sample.compat

import android.os.Parcelable
import kotlinx.parcelize.Parcelize
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json

/**
 * kotlinx-serialization and Parcelize fixtures compiled only when `-PsampleCompatPlugins` includes
 * `serialization-parcelize`.
 */
@Serializable
data class CompatSampleSerializablePayload(
    val id: Int,
    val label: String,
)

@Parcelize
data class CompatSampleParcelablePayload(
    val id: Int,
    val name: String,
) : Parcelable

object CompatSampleSerializationFixtures {
    fun encode(): String = Json.encodeToString(CompatSampleSerializablePayload(1, "sample-compat"))

    fun parcel(): CompatSampleParcelablePayload = CompatSampleParcelablePayload(1, "sample-compat")
}
