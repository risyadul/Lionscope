package com.vendor.analytics

import okhttp3.Interceptor
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response

/** Synthetic third-party SDK synchronous OkHttp caller for live stack-walk tests. */
object FakeAnalyticsClient {
    fun flush(client: OkHttpClient, url: String): String =
        client.newCall(Request.Builder().url(url).build()).execute().use { it.body!!.string() }
}

/** Non-infrastructure third-party OkHttp interceptor used to ensure stack walks skip frames above RealCall. */
class VendorAnalyticsInterceptor(private val tag: String = "analytics") : Interceptor {
    override fun intercept(chain: Interceptor.Chain): Response =
        chain.proceed(chain.request().newBuilder().header("X-Vendor-Tag", tag).build())
}

/** Subclass of `OkHttpClient` declared in an excluded package (`super()` must never be rewritten). */
class VendorAnalyticsOkHttpClient : OkHttpClient()
