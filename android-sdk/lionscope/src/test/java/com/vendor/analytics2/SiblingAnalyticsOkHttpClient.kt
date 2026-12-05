package com.vendor.analytics2

import okhttp3.OkHttpClient

/** Sibling package sharing a string prefix with `com.vendor.analytics` to test dot-boundary exclusion. */
class SiblingAnalyticsOkHttpClient : OkHttpClient()
