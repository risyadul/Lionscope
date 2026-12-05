package com.example.shop

import okhttp3.Interceptor
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response

/** Synthetic app-owned Retrofit interface and caller for `OkHttpAutoCaptureTest`. */
interface FakeAppCatalogApi {
    fun list()
}

object FakeAppCatalogCaller {
    fun fetch(client: OkHttpClient, url: String): String =
        client.newCall(Request.Builder().url(url).build()).execute().use { it.body!!.string() }
}

/** App-owned interceptor that performs a synchronous nested OkHttp call (e.g. token refresh). */
class AppTokenRefreshInterceptor(
    private val tokenClient: OkHttpClient,
    private val tokenUrl: String,
) : Interceptor {
    override fun intercept(chain: Interceptor.Chain): Response {
        val token = FakeAppCatalogCaller.fetch(tokenClient, tokenUrl)
        return chain.proceed(chain.request().newBuilder().header("X-Refreshed-Token", token).build())
    }
}
