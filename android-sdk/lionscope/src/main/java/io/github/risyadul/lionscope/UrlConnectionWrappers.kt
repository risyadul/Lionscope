package io.github.risyadul.lionscope

import android.os.Build
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.ProtocolException
import java.net.URL
import java.security.Permission
import java.security.Principal
import java.security.cert.Certificate
import javax.net.ssl.HostnameVerifier
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLPeerUnverifiedException
import javax.net.ssl.SSLSocketFactory

/** Delegating `HttpURLConnection` wrapper for plain HTTP URLs. */
internal class LionscopeHttpURLConnection(
    private val delegate: HttpURLConnection,
    private val exchange: UrlConnectionExchange,
) : HttpURLConnection(delegate.url), LionscopeUrlConnection {

    override fun finishIfOpen() = exchange.finishIfOpen()

    @Throws(IOException::class)
    override fun connect() = exchange.onConnect()

    override fun disconnect() = exchange.onDisconnect()

    override fun usingProxy(): Boolean = delegate.usingProxy()

    override fun setConnectTimeout(timeout: Int) {
        delegate.connectTimeout = timeout
    }

    override fun getConnectTimeout(): Int = delegate.connectTimeout

    override fun setReadTimeout(timeout: Int) {
        delegate.readTimeout = timeout
    }

    override fun getReadTimeout(): Int = delegate.readTimeout

    override fun getURL(): URL = delegate.url

    override fun getContentLength(): Int = exchange.onHeaderRead { delegate.contentLength }

    override fun getContentLengthLong(): Long = exchange.onHeaderRead {
        if (Build.VERSION.SDK_INT == 0 || Build.VERSION.SDK_INT >= 24) {
            delegate.contentLengthLong
        } else {
            delegate.getHeaderField("content-length")?.trim()?.toLongOrNull() ?: delegate.contentLength.toLong()
        }
    }

    override fun getContentType(): String? = exchange.onHeaderRead { delegate.contentType }

    override fun getContentEncoding(): String? = exchange.onHeaderRead { delegate.contentEncoding }

    override fun getExpiration(): Long = exchange.onHeaderRead { delegate.expiration }

    override fun getDate(): Long = exchange.onHeaderRead { delegate.date }

    override fun getLastModified(): Long = exchange.onHeaderRead { delegate.lastModified }

    override fun getHeaderField(name: String?): String? = exchange.onHeaderRead { delegate.getHeaderField(name) }

    override fun getHeaderFields(): Map<String?, List<String>> = exchange.onHeaderRead { delegate.headerFields }

    override fun getHeaderFieldInt(name: String?, default: Int): Int =
        exchange.onHeaderRead { delegate.getHeaderFieldInt(name, default) }

    override fun getHeaderFieldLong(name: String?, default: Long): Long = exchange.onHeaderRead {
        if (Build.VERSION.SDK_INT == 0 || Build.VERSION.SDK_INT >= 24) {
            delegate.getHeaderFieldLong(name, default)
        } else {
            delegate.getHeaderField(name)?.trim()?.toLongOrNull() ?: default
        }
    }

    override fun getHeaderFieldDate(name: String?, default: Long): Long =
        exchange.onHeaderRead { delegate.getHeaderFieldDate(name, default) }

    override fun getHeaderFieldKey(n: Int): String? = exchange.onHeaderRead { delegate.getHeaderFieldKey(n) }

    override fun getHeaderField(n: Int): String? = exchange.onHeaderRead { delegate.getHeaderField(n) }

    @Throws(IOException::class)
    override fun getContent(): Any? = exchange.onGetContent { delegate.content }

    @Throws(IOException::class)
    override fun getContent(classes: Array<out Class<*>>?): Any? =
        exchange.onGetContent { delegate.getContent(classes) }

    @Throws(IOException::class)
    override fun getPermission(): Permission = delegate.permission

    @Throws(IOException::class)
    override fun getInputStream(): InputStream = exchange.onGetInputStream()

    @Throws(IOException::class)
    override fun getOutputStream(): OutputStream = exchange.onGetOutputStream()

    override fun getErrorStream(): InputStream? = exchange.onGetErrorStream()

    @Throws(IOException::class)
    override fun getResponseCode(): Int = exchange.onGetResponseCode()

    @Throws(IOException::class)
    override fun getResponseMessage(): String? = exchange.onGetResponseMessage()

    override fun setDoInput(doinput: Boolean) {
        delegate.doInput = doinput
    }

    override fun getDoInput(): Boolean = delegate.doInput

    override fun setDoOutput(dooutput: Boolean) {
        delegate.doOutput = dooutput
    }

    override fun getDoOutput(): Boolean = delegate.doOutput

    override fun setAllowUserInteraction(allowuserinteraction: Boolean) {
        delegate.allowUserInteraction = allowuserinteraction
    }

    override fun getAllowUserInteraction(): Boolean = delegate.allowUserInteraction

    override fun setUseCaches(usecaches: Boolean) {
        delegate.useCaches = usecaches
    }

    override fun getUseCaches(): Boolean = delegate.useCaches

    override fun setIfModifiedSince(ifmodifiedsince: Long) {
        delegate.ifModifiedSince = ifmodifiedsince
    }

    override fun getIfModifiedSince(): Long = delegate.ifModifiedSince

    override fun getDefaultUseCaches(): Boolean = delegate.defaultUseCaches

    override fun setDefaultUseCaches(defaultusecaches: Boolean) {
        delegate.defaultUseCaches = defaultusecaches
    }

    override fun setRequestProperty(key: String?, value: String?) {
        delegate.setRequestProperty(key, value)
        exchange.onSetRequestProperty(key, value)
    }

    override fun addRequestProperty(key: String?, value: String?) {
        delegate.addRequestProperty(key, value)
        exchange.onAddRequestProperty(key, value)
    }

    override fun getRequestProperty(key: String?): String? = delegate.getRequestProperty(key)

    override fun getRequestProperties(): Map<String, List<String>> = delegate.requestProperties

    override fun setFixedLengthStreamingMode(contentLength: Int) {
        delegate.setFixedLengthStreamingMode(contentLength)
    }

    override fun setFixedLengthStreamingMode(contentLength: Long) {
        delegate.setFixedLengthStreamingMode(contentLength)
    }

    override fun setChunkedStreamingMode(chunklen: Int) {
        delegate.setChunkedStreamingMode(chunklen)
    }

    override fun setInstanceFollowRedirects(followRedirects: Boolean) {
        delegate.instanceFollowRedirects = followRedirects
    }

    override fun getInstanceFollowRedirects(): Boolean = delegate.instanceFollowRedirects

    @Throws(ProtocolException::class)
    override fun setRequestMethod(method: String?) {
        delegate.requestMethod = method
    }

    override fun getRequestMethod(): String = delegate.requestMethod

    override fun toString(): String = delegate.toString()
}

/** Delegating `HttpsURLConnection` wrapper preserving all TLS/HTTPS-specific methods. */
internal class LionscopeHttpsURLConnection(
    private val delegate: HttpsURLConnection,
    private val exchange: UrlConnectionExchange,
) : HttpsURLConnection(delegate.url), LionscopeUrlConnection {

    override fun finishIfOpen() = exchange.finishIfOpen()

    @Throws(IOException::class)
    override fun connect() = exchange.onConnect()

    override fun disconnect() = exchange.onDisconnect()

    override fun usingProxy(): Boolean = delegate.usingProxy()

    override fun setConnectTimeout(timeout: Int) {
        delegate.connectTimeout = timeout
    }

    override fun getConnectTimeout(): Int = delegate.connectTimeout

    override fun setReadTimeout(timeout: Int) {
        delegate.readTimeout = timeout
    }

    override fun getReadTimeout(): Int = delegate.readTimeout

    override fun getURL(): URL = delegate.url

    override fun getContentLength(): Int = exchange.onHeaderRead { delegate.contentLength }

    override fun getContentLengthLong(): Long = exchange.onHeaderRead {
        if (Build.VERSION.SDK_INT == 0 || Build.VERSION.SDK_INT >= 24) {
            delegate.contentLengthLong
        } else {
            delegate.getHeaderField("content-length")?.trim()?.toLongOrNull() ?: delegate.contentLength.toLong()
        }
    }

    override fun getContentType(): String? = exchange.onHeaderRead { delegate.contentType }

    override fun getContentEncoding(): String? = exchange.onHeaderRead { delegate.contentEncoding }

    override fun getExpiration(): Long = exchange.onHeaderRead { delegate.expiration }

    override fun getDate(): Long = exchange.onHeaderRead { delegate.date }

    override fun getLastModified(): Long = exchange.onHeaderRead { delegate.lastModified }

    override fun getHeaderField(name: String?): String? = exchange.onHeaderRead { delegate.getHeaderField(name) }

    override fun getHeaderFields(): Map<String?, List<String>> = exchange.onHeaderRead { delegate.headerFields }

    override fun getHeaderFieldInt(name: String?, default: Int): Int =
        exchange.onHeaderRead { delegate.getHeaderFieldInt(name, default) }

    override fun getHeaderFieldLong(name: String?, default: Long): Long = exchange.onHeaderRead {
        if (Build.VERSION.SDK_INT == 0 || Build.VERSION.SDK_INT >= 24) {
            delegate.getHeaderFieldLong(name, default)
        } else {
            delegate.getHeaderField(name)?.trim()?.toLongOrNull() ?: default
        }
    }

    override fun getHeaderFieldDate(name: String?, default: Long): Long =
        exchange.onHeaderRead { delegate.getHeaderFieldDate(name, default) }

    override fun getHeaderFieldKey(n: Int): String? = exchange.onHeaderRead { delegate.getHeaderFieldKey(n) }

    override fun getHeaderField(n: Int): String? = exchange.onHeaderRead { delegate.getHeaderField(n) }

    @Throws(IOException::class)
    override fun getContent(): Any? = exchange.onGetContent { delegate.content }

    @Throws(IOException::class)
    override fun getContent(classes: Array<out Class<*>>?): Any? =
        exchange.onGetContent { delegate.getContent(classes) }

    @Throws(IOException::class)
    override fun getPermission(): Permission = delegate.permission

    @Throws(IOException::class)
    override fun getInputStream(): InputStream = exchange.onGetInputStream()

    @Throws(IOException::class)
    override fun getOutputStream(): OutputStream = exchange.onGetOutputStream()

    override fun getErrorStream(): InputStream? = exchange.onGetErrorStream()

    @Throws(IOException::class)
    override fun getResponseCode(): Int = exchange.onGetResponseCode()

    @Throws(IOException::class)
    override fun getResponseMessage(): String? = exchange.onGetResponseMessage()

    override fun setDoInput(doinput: Boolean) {
        delegate.doInput = doinput
    }

    override fun getDoInput(): Boolean = delegate.doInput

    override fun setDoOutput(dooutput: Boolean) {
        delegate.doOutput = dooutput
    }

    override fun getDoOutput(): Boolean = delegate.doOutput

    override fun setAllowUserInteraction(allowuserinteraction: Boolean) {
        delegate.allowUserInteraction = allowuserinteraction
    }

    override fun getAllowUserInteraction(): Boolean = delegate.allowUserInteraction

    override fun setUseCaches(usecaches: Boolean) {
        delegate.useCaches = usecaches
    }

    override fun getUseCaches(): Boolean = delegate.useCaches

    override fun setIfModifiedSince(ifmodifiedsince: Long) {
        delegate.ifModifiedSince = ifmodifiedsince
    }

    override fun getIfModifiedSince(): Long = delegate.ifModifiedSince

    override fun getDefaultUseCaches(): Boolean = delegate.defaultUseCaches

    override fun setDefaultUseCaches(defaultusecaches: Boolean) {
        delegate.defaultUseCaches = defaultusecaches
    }

    override fun setRequestProperty(key: String?, value: String?) {
        delegate.setRequestProperty(key, value)
        exchange.onSetRequestProperty(key, value)
    }

    override fun addRequestProperty(key: String?, value: String?) {
        delegate.addRequestProperty(key, value)
        exchange.onAddRequestProperty(key, value)
    }

    override fun getRequestProperty(key: String?): String? = delegate.getRequestProperty(key)

    override fun getRequestProperties(): Map<String, List<String>> = delegate.requestProperties

    override fun setFixedLengthStreamingMode(contentLength: Int) {
        delegate.setFixedLengthStreamingMode(contentLength)
    }

    override fun setFixedLengthStreamingMode(contentLength: Long) {
        delegate.setFixedLengthStreamingMode(contentLength)
    }

    override fun setChunkedStreamingMode(chunklen: Int) {
        delegate.setChunkedStreamingMode(chunklen)
    }

    override fun setInstanceFollowRedirects(followRedirects: Boolean) {
        delegate.instanceFollowRedirects = followRedirects
    }

    override fun getInstanceFollowRedirects(): Boolean = delegate.instanceFollowRedirects

    @Throws(ProtocolException::class)
    override fun setRequestMethod(method: String?) {
        delegate.requestMethod = method
    }

    override fun getRequestMethod(): String = delegate.requestMethod

    override fun getCipherSuite(): String = delegate.cipherSuite

    override fun getLocalCertificates(): Array<Certificate>? = delegate.localCertificates

    @Throws(SSLPeerUnverifiedException::class)
    override fun getServerCertificates(): Array<Certificate> = delegate.serverCertificates

    @Throws(SSLPeerUnverifiedException::class)
    override fun getPeerPrincipal(): Principal = delegate.peerPrincipal

    override fun getLocalPrincipal(): Principal? = delegate.localPrincipal

    override fun setHostnameVerifier(v: HostnameVerifier?) {
        delegate.hostnameVerifier = v
    }

    override fun getHostnameVerifier(): HostnameVerifier = delegate.hostnameVerifier

    override fun setSSLSocketFactory(sf: SSLSocketFactory?) {
        delegate.sslSocketFactory = sf
    }

    override fun getSSLSocketFactory(): SSLSocketFactory = delegate.sslSocketFactory

    override fun toString(): String = delegate.toString()
}
