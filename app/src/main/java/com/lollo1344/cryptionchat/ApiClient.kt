package com.lollo1344.cryptionchat

import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import com.google.gson.GsonBuilder
import okhttp3.CertificatePinner
import okhttp3.ConnectionPool
import okhttp3.Dispatcher
import okhttp3.Dns
import okhttp3.FormBody
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MultipartBody
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import retrofit2.Retrofit
import retrofit2.converter.gson.GsonConverterFactory
import java.io.IOException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.URI
import java.net.UnknownHostException
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

object ApiClient {
    const val BASE_URL = "https://your-server.example.com/CryptionChat/"
    private const val TAG = "ApiClient"
    private const val UNIFORM_USER_AGENT = "okhttp/4.12.0"

    private val BASE_HTTP_URL: HttpUrl? = BASE_URL.toHttpUrlOrNull()

    private var _okHttpClient: OkHttpClient? = null
    private var _externalHttpClient: OkHttpClient? = null
    private var _apiService: ApiService? = null
    private val isRedirectingToAuth = AtomicBoolean(false)

    @Volatile private var cachedAuthToken: String? = null
    @Volatile private var cachedUserId: Int = -1
    @Volatile private var prefsCacheInitialized = false
    private var prefsChangeListener: SharedPreferences.OnSharedPreferenceChangeListener? = null

    private const val TOR_REACHABLE_CACHE_MS = 5_000L
    @Volatile private var lastTorReachableElapsedMs: Long = 0L
    @Volatile private var lastTorReachableEndpoint: String = ""

    fun resetUnauthorizedRedirectFlag() {
        isRedirectingToAuth.set(false)
    }

    /**
     * Verifica in modo rigoroso che un URL appartenga esattamente all'origine/path di [BASE_URL]
     * (scheme=https, stesso host, stessa porta e stesso prefisso di percorso `/CryptionChat/`).
     */
    internal fun isBackendOriginUrl(url: HttpUrl?): Boolean {
        val base = BASE_HTTP_URL ?: return false
        if (url == null) return false
        if (!url.scheme.equals("https", ignoreCase = true)) return false
        if (!url.host.equals(base.host, ignoreCase = true)) return false
        if (url.port != base.port) return false
        return url.encodedPath.startsWith(base.encodedPath)
    }

    internal fun isBackendOriginUrl(rawUrl: String?): Boolean {
        if (rawUrl.isNullOrBlank()) return false
        return isBackendOriginUrl(rawUrl.trim().toHttpUrlOrNull())
    }

    internal fun shouldAttachAuthHeader(url: HttpUrl?, token: String?): Boolean {
        return !token.isNullOrEmpty() && isBackendOriginUrl(url)
    }

    private fun ensureAuthCacheRegistered(context: Context) {
        val prefs = SecurePrefs.get(context.applicationContext)
        if (!prefsCacheInitialized) {
            synchronized(this) {
                if (!prefsCacheInitialized) {
                    cachedAuthToken = prefs.getString("auth_token", null)
                    cachedUserId = prefs.getInt("user_id", -1)
                    val listener = SharedPreferences.OnSharedPreferenceChangeListener { sp, key ->
                        when (key) {
                            null -> {
                                cachedAuthToken = sp.getString("auth_token", null)
                                cachedUserId = sp.getInt("user_id", -1)
                            }
                            "auth_token" -> cachedAuthToken = sp.getString("auth_token", null)
                            "user_id" -> cachedUserId = sp.getInt("user_id", -1)
                        }
                    }
                    prefsChangeListener = listener
                    prefs.registerOnSharedPreferenceChangeListener(listener)
                    prefsCacheInitialized = true
                }
            }
        }
    }

    fun init(context: Context) {
        val appCtx = context.applicationContext
        ensureAuthCacheRegistered(appCtx)
        lastTorReachableElapsedMs = 0L
        _okHttpClient = buildClient(appCtx)
        _externalHttpClient = buildExternalClient(appCtx)
        _apiService = buildRetrofit(_okHttpClient!!)
    }

    fun reloadConfiguration(context: Context) {
        init(context)
    }

    val instance: ApiService
        get() {
            if (_apiService == null) {
                throw IllegalStateException("ApiClient non inizializzato. Assicurati di chiamare ApiClient.init(context) nella classe Application.")
            }
            return _apiService!!
        }

    val okHttpClient: OkHttpClient
        get() {
            if (_okHttpClient == null) {
                throw IllegalStateException("ApiClient non inizializzato.")
            }
            return _okHttpClient!!
        }

    /**
     * Client HTTP dedicato alle richieste verso host di terze parti (modelli Vosk/Whisper,
     * Pollinations AI, MyMemory): rispetta Tor SOCKS5 fail-closed e User-Agent uniforme,
     * ma NON allega mai `Authorization: Bearer` e NON applica il CertificatePinner del backend.
     */
    fun getExternalHttpClient(context: Context): OkHttpClient {
        val existing = _externalHttpClient
        if (existing != null) return existing
        return synchronized(this) {
            _externalHttpClient ?: buildExternalClient(context.applicationContext).also {
                _externalHttpClient = it
            }
        }
    }

    private fun applyCertificatePinning(builder: OkHttpClient.Builder): OkHttpClient.Builder {
        val host = try { URI(BASE_URL).host } catch (_: Exception) { null }
        if (!host.isNullOrBlank() && !host.contains("example.com")) {
            val pinner = CertificatePinner.Builder()
                // Catena SPKI Let's Encrypt / ISRG verificata per il server di produzione
                .add(host, "sha256/LoMHBotttiDko50Gi13uXW71eIy7LAttI+rYT8wXF4w=") // Let's Encrypt YR1
                .add(host, "sha256/fk6IOKit1ild5647BH06ujSIq5XbCgqlbYl6ANhhi88=") // ISRG Root YR
                .add(host, "sha256/C5+lpZ7tcVwmwQIMcRtPbsQtWLABXhQzejna0wHFr8M=") // ISRG Root X1
                .build()
            builder.certificatePinner(pinner)
        }
        return builder
    }

    /**
     * Scarica il contenuto testuale di un URL usando [okHttpClient] (Tor SOCKS5, DNS fail-closed,
     * CertificatePinner su backend e User-Agent uniforme).
     */
    fun fetchUrlAsString(url: String): String? {
        return try {
            val request = Request.Builder()
                .url(url)
                .get()
                .build()
            okHttpClient.newCall(request).execute().use { response ->
                if (!response.isSuccessful) return null
                response.body?.string()
            }
        } catch (e: Exception) {
            Log.e(TAG, "Errore durante fetchUrlAsString (${e.javaClass.simpleName})")
            null
        }
    }

    private fun isNumericIpLiteral(host: String): Boolean {
        return host.matches(Regex("^\\d{1,3}(\\.\\d{1,3}){3}$")) || host.contains(":")
    }

    private fun configureNetworkSecurity(
        builder: OkHttpClient.Builder,
        context: Context,
        pinBackend: Boolean
    ): OkHttpClient.Builder {
        if (pinBackend) {
            applyCertificatePinning(builder)
        }
        builder.protocols(listOf(Protocol.HTTP_1_1))

        builder.addInterceptor { chain ->
            val updatedRequest = chain.request().newBuilder()
                .header("User-Agent", UNIFORM_USER_AGENT)
                .build()
            chain.proceed(updatedRequest)
        }

        // Fail-closed se SecurePrefs e' in fallback RAM con file cifrato preesistente su disco
        // (impossibile verificare se Tor era abilitato dall'utente).
        if (SecurePrefs.isFallbackWithExistingPrefsOnDisk()) {
            builder.dns(Dns { hostname ->
                throw UnknownHostException("DNS bloccato: archivio preferenze temporaneamente non leggibile ($hostname)")
            })
            builder.addInterceptor { _ ->
                throw IOException("Archivio sicuro non leggibile: traffico di rete sospeso (fail-closed).")
            }
            return builder
        }

        var directAllowed = false
        try {
            val prefs = SecurePrefs.get(context)
            val useProxy = prefs.getBoolean("use_proxy", false)

            if (useProxy) {
                val host = (prefs.getString("proxy_host", "127.0.0.1") ?: "127.0.0.1")
                    .trim()
                    .ifEmpty { "127.0.0.1" }
                val portStr = prefs.getString("proxy_port", "9050")?.trim()
                val port = portStr?.toIntOrNull()?.takeIf { it in 1..65535 }
                    ?: throw IllegalArgumentException("Porta proxy non valida")

                // Evita qualsiasi risoluzione DNS locale se proxy_host e' un hostname
                val proxyAddress = when {
                    host == "127.0.0.1" -> InetSocketAddress(InetAddress.getByAddress(byteArrayOf(127, 0, 0, 1)), port)
                    isNumericIpLiteral(host) -> InetSocketAddress(host, port)
                    else -> InetSocketAddress.createUnresolved(host, port)
                }
                builder.proxy(Proxy(Proxy.Type.SOCKS, proxyAddress))

                builder.dns(Dns { hostname ->
                    throw UnknownHostException("Risoluzione DNS locale bloccata con Tor attivo: $hostname")
                })

                builder.addInterceptor { chain ->
                    val endpoint = "$host:$port"
                    val nowElapsed = SystemClock.elapsedRealtime()
                    val recentlyVerified = lastTorReachableEndpoint == endpoint &&
                        lastTorReachableElapsedMs > 0L &&
                        (nowElapsed - lastTorReachableElapsedMs) < TOR_REACHABLE_CACHE_MS
                    if (!recentlyVerified) {
                        if (!OrbotHelper.isTorProxyReachable(host, port)) {
                            lastTorReachableElapsedMs = 0L
                            throw IOException("Proxy Tor non raggiungibile (fail-closed).")
                        }
                        lastTorReachableEndpoint = endpoint
                        lastTorReachableElapsedMs = nowElapsed
                    }
                    try {
                        chain.proceed(chain.request())
                    } catch (e: IOException) {
                        lastTorReachableElapsedMs = 0L
                        throw e
                    }
                }
            } else {
                directAllowed = true
                builder.proxy(Proxy.NO_PROXY)
            }
        } catch (e: Exception) {
            Log.e(TAG, "Errore durante la configurazione del proxy (${e.javaClass.simpleName}).")
            if (directAllowed) {
                builder.proxy(Proxy.NO_PROXY)
            } else {
                builder.dns(Dns { hostname ->
                    throw UnknownHostException("DNS locale bloccato (fail-closed): $hostname")
                })
                builder.proxy(
                    Proxy(
                        Proxy.Type.SOCKS,
                        InetSocketAddress(InetAddress.getByAddress(byteArrayOf(127, 0, 0, 1)), 1)
                    )
                )
                builder.addInterceptor { _ ->
                    throw IOException("Configurazione proxy Tor fallita: traffico bloccato (fail-closed).", e)
                }
            }
        }

        return builder
    }

    private fun isFastOutboundSendRequest(request: Request): Boolean {
        val form = request.body as? FormBody ?: return false
        return isFormAction(form, "send_message", "update_typing_status")
    }

    internal fun isLongPollRequest(request: Request): Boolean {
        val form = request.body as? FormBody ?: return false
        return isFormAction(form, "unified_poll")
    }

    internal fun isFormAction(form: FormBody, vararg actions: String): Boolean {
        for (i in 0 until form.size) {
            if (form.name(i) == "action") {
                val act = form.value(i)
                return actions.any { it == act }
            }
        }
        return false
    }

    internal fun resolveLongPollReadTimeoutMs(useProxy: Boolean): Int {
        return if (useProxy) 50_000 else 35_000
    }

    private fun isLongTransferRequest(request: Request): Boolean {
        if (request.body is MultipartBody) return true
        if (request.header("Range") != null) return true
        if (request.header("Connection").equals("close", ignoreCase = true)) return true
        val path = request.url.encodedPath.lowercase()
        return path.endsWith(".apk") ||
            path.endsWith(".zip") ||
            path.endsWith(".bin") ||
            path.endsWith(".mp4") ||
            path.endsWith(".m4a") ||
            path.endsWith(".ogg") ||
            path.contains("download.php") ||
            path.contains("upload_apk.php") ||
            path.contains("upload_profile_picture.php")
    }

    private fun buildExternalClient(context: Context): OkHttpClient {
        val useProxy = try {
            SecurePrefs.get(context).getBoolean("use_proxy", false)
        } catch (_: Exception) {
            false
        }
        return configureNetworkSecurity(OkHttpClient.Builder(), context, pinBackend = false)
            .connectTimeout(if (useProxy) 30L else 15L, TimeUnit.SECONDS)
            .readTimeout(if (useProxy) 90L else 60L, TimeUnit.SECONDS)
            .writeTimeout(60L, TimeUnit.SECONDS)
            .retryOnConnectionFailure(true)
            .addInterceptor { chain ->
                if (!PendingMessageManager.isNetworkCurrentlyConnected(context)) {
                    throw IOException("Dispositivo offline: richiesta sospesa senza consumo radio.")
                }
                chain.proceed(chain.request())
            }
            .build()
    }

    private fun buildClient(context: Context): OkHttpClient {
        val useProxy = try {
            SecurePrefs.get(context).getBoolean("use_proxy", false)
        } catch (_: Exception) {
            false
        }
        val dispatcher = Dispatcher().apply {
            maxRequests = 64
            maxRequestsPerHost = 16
        }

        val apiConnectSec = if (useProxy) 25L else 12L
        val apiIoSec = if (useProxy) 35L else 18L

        val builder = configureNetworkSecurity(OkHttpClient.Builder(), context, pinBackend = true)
            .dispatcher(dispatcher)
            .connectionPool(ConnectionPool(8, 90, TimeUnit.SECONDS))
            .connectTimeout(apiConnectSec, TimeUnit.SECONDS)
            .readTimeout(apiIoSec, TimeUnit.SECONDS)
            .writeTimeout(apiIoSec, TimeUnit.SECONDS)
            .retryOnConnectionFailure(true)

        builder.addInterceptor { chain ->
            if (!PendingMessageManager.isNetworkCurrentlyConnected(context)) {
                throw IOException("Dispositivo offline: richiesta sospesa senza consumo radio.")
            }
            val req = chain.request()
            when {
                isLongTransferRequest(req) -> {
                    chain
                        .withConnectTimeout(maxOf(chain.connectTimeoutMillis(), 45_000), TimeUnit.MILLISECONDS)
                        .withReadTimeout(maxOf(chain.readTimeoutMillis(), 10 * 60 * 1000), TimeUnit.MILLISECONDS)
                        .withWriteTimeout(maxOf(chain.writeTimeoutMillis(), 10 * 60 * 1000), TimeUnit.MILLISECONDS)
                        .proceed(req)
                }
                isFastOutboundSendRequest(req) -> {
                    val fastConnectMs = if (useProxy) 20_000 else 7_000
                    val fastIoMs = if (useProxy) 25_000 else 10_000
                    chain
                        .withConnectTimeout(fastConnectMs, TimeUnit.MILLISECONDS)
                        .withReadTimeout(fastIoMs, TimeUnit.MILLISECONDS)
                        .withWriteTimeout(fastIoMs, TimeUnit.MILLISECONDS)
                        .proceed(req)
                }
                isLongPollRequest(req) -> {
                    val longPollReadMs = resolveLongPollReadTimeoutMs(useProxy)
                    chain
                        .withReadTimeout(longPollReadMs, TimeUnit.MILLISECONDS)
                        .proceed(req)
                }
                else -> chain.proceed(req)
            }
        }

        // Allega Bearer auth_token e gestisce 401 ESCLUSIVAMENTE verso l'origine del backend CryptionChat.
        // Flusso legacy auto_migrate_token rimosso: in caso di token assente e' richiesto un nuovo login.
        builder.addInterceptor { chain ->
            val request = chain.request()
            ensureAuthCacheRegistered(context)
            val token = cachedAuthToken
            val isBackend = isBackendOriginUrl(request.url)

            val requestBuilder = request.newBuilder()
            if (isBackend && shouldAttachAuthHeader(request.url, token)) {
                requestBuilder.header("Authorization", "Bearer $token")
            }

            val finalResponse = chain.proceed(requestBuilder.build())

            if (isBackend && finalResponse.code == 401) {
                val sentBearerToken = if (shouldAttachAuthHeader(request.url, token)) token else null

                val shouldRedirect = synchronized(this@ApiClient) {
                    val prefs = SecurePrefs.get(context)
                    val currentUserId = prefs.getInt("user_id", -1)
                    val currentToken = prefs.getString("auth_token", null)
                    val tokenMatches = sentBearerToken.isNullOrEmpty() ||
                        currentToken.isNullOrEmpty() ||
                        sentBearerToken == currentToken
                    if (currentUserId != -1 && tokenMatches && isRedirectingToAuth.compareAndSet(false, true)) {
                        SessionLifecycleHelper.clearSessionCredentialsOnly(prefs, currentUserId)
                        cachedAuthToken = null
                        cachedUserId = -1
                        true
                    } else {
                        false
                    }
                }

                if (shouldRedirect) {
                    Handler(Looper.getMainLooper()).post {
                        Log.e(TAG, "Ricevuto 401 Unauthorized dal backend. Logout sessione senza formattazione locale.")
                        try { ServiceScheduler.stopServiceAndWatchdog(context) } catch (_: Exception) {}

                        val intent = Intent(context, AuthActivity::class.java).apply {
                            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK
                        }
                        context.startActivity(intent)
                        Handler(Looper.getMainLooper()).postDelayed({
                            isRedirectingToAuth.set(false)
                        }, 2000L)
                    }
                }
            }

            finalResponse
        }

        return builder.build()
    }

    private fun buildRetrofit(client: OkHttpClient): ApiService {
        val gson = GsonBuilder()
            .setLenient()
            .create()

        return Retrofit.Builder()
            .baseUrl(BASE_URL)
            .client(client)
            .addConverterFactory(GsonConverterFactory.create(gson))
            .build()
            .create(ApiService::class.java)
    }
}
