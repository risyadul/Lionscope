package com.vendor.payments

import okhttp3.Interceptor
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response

/** Synthetic third-party Retrofit service interface for `OkHttpAutoCaptureTest`. */
interface FakeVendorPaymentsApi {
    fun charge()
}

/** Non-infrastructure third-party OkHttp interceptor in a distinct vendor package for deep-chain stack-walk tests. */
class VendorPaymentInterceptor(private val index: Int) : Interceptor {
    override fun intercept(chain: Interceptor.Chain): Response =
        chain.proceed(chain.request().newBuilder().header("X-Pay-Step-$index", "1").build())
}

/** Third-party interceptor that performs a synchronous nested OkHttp call on a separate client. */
class VendorNestedCallInterceptor(
    private val innerClient: OkHttpClient,
    private val innerUrl: String,
) : Interceptor {
    override fun intercept(chain: Interceptor.Chain): Response {
        innerClient.newCall(Request.Builder().url(innerUrl).build()).execute().close()
        return chain.proceed(chain.request())
    }
}
