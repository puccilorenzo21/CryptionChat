package com.lollo1344.cryptionchat

import android.content.Context
import android.util.Log
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import okhttp3.FormBody
import okhttp3.Request
import org.json.JSONArray
import org.json.JSONObject
import org.webrtc.PeerConnection
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.concurrent.TimeUnit

object MeteredcaManager {
    private const val TAG = "MeteredcaManager"
    private val meteredScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    private const val APP_PRIMARY = "account1"
    private const val APP_FAST = "account2"
    private const val LIMIT_BYTES = 400L * 1024L * 1024L

    private const val HTTP_TIMEOUT_SECONDS = 4L
    private const val CALL_FETCH_TIMEOUT_MS = 2_500L
    private const val CACHE_DURATION_MS = 12 * 60 * 60 * 1000L
    private const val PREF_ICE_CACHE_JSON = "ice_cache_json"
    private const val PREF_ICE_CACHE_APP = "ice_cache_app"
    private const val PREF_ICE_CACHE_TS = "ice_cache_ts"
    private const val PREF_ACTIVE_CALL_APP = "active_call_metered_app"
    private const val PUBLIC_STUN_URL = "stun:stun.relay.metered.ca:80"

    private val client by lazy {
        ApiClient.okHttpClient.newBuilder()
            .connectTimeout(HTTP_TIMEOUT_SECONDS, TimeUnit.SECONDS)
            .readTimeout(HTTP_TIMEOUT_SECONDS, TimeUnit.SECONDS)
            .build()
    }

    private data class IceCacheEntry(
        val servers: List<PeerConnection.IceServer>,
        val appName: String,
        val timestampMs: Long
    )

    private val cacheLock = Any()

    @Volatile
    private var cachedEntry: IceCacheEntry? = null
    @Volatile
    private var persistentCacheLoaded: Boolean = false
    @Volatile
    private var inFlightFetch: Deferred<IceCacheEntry?>? = null

    fun clearCache() {
        synchronized(cacheLock) {
            cachedEntry = null
            persistentCacheLoaded = false
            inFlightFetch?.cancel()
            inFlightFetch = null
        }
    }

    private fun loadPersistentCacheIfNeeded(context: Context) {
        if (persistentCacheLoaded) return
        synchronized(cacheLock) {
            if (persistentCacheLoaded) return
            try {
                val prefs = SecurePrefs.get(context)
                val json = prefs.getString(PREF_ICE_CACHE_JSON, null)
                val app = prefs.getString(PREF_ICE_CACHE_APP, null)
                val ts = prefs.getLong(PREF_ICE_CACHE_TS, 0L)
                if (!json.isNullOrBlank() && !app.isNullOrBlank() && ts > 0L) {
                    val servers = parseIceServersJson(json)
                    if (servers.isNotEmpty()) {
                        cachedEntry = IceCacheEntry(servers, app, ts)
                    }
                }
            } catch (e: Exception) {
                Log.w(TAG, "Errore caricamento cache ICE persistente (${e.javaClass.simpleName})")
            } finally {
                persistentCacheLoaded = true
            }
        }
    }

    private fun isCompatibleWithQuota(entry: IceCacheEntry, useAccount2: Boolean): Boolean {
        return entry.appName != APP_FAST || useAccount2
    }

    private fun isFresh(entry: IceCacheEntry): Boolean {
        val age = System.currentTimeMillis() - entry.timestampMs
        return age in 0 until CACHE_DURATION_MS
    }

    private fun setActiveCallApp(context: Context, appName: String) {
        val prefs = SecurePrefs.get(context)
        if (prefs.getString(PREF_ACTIVE_CALL_APP, null) != appName) {
            prefs.edit().putString(PREF_ACTIVE_CALL_APP, appName).apply()
        }
    }

    private fun getOrStartFetchDeferred(context: Context, useAccount2: Boolean): Deferred<IceCacheEntry?> {
        val appCtx = context.applicationContext
        synchronized(cacheLock) {
            val existing = inFlightFetch
            if (existing != null && existing.isActive) {
                return existing
            }
            val deferred = meteredScope.async {
                try {
                    fetchIceServersInternal(appCtx, useAccount2)
                } finally {
                    synchronized(cacheLock) {
                        inFlightFetch = null
                    }
                }
            }
            inFlightFetch = deferred
            return deferred
        }
    }

    fun preloadIceServers(context: Context) {
        val appCtx = context.applicationContext
        if (SecurePrefs.get(appCtx).getBoolean("use_proxy", false)) return
        meteredScope.launch {
            try {
                loadPersistentCacheIfNeeded(appCtx)
                val useAccount2 = checkAndManageUsage(appCtx)
                val current = cachedEntry
                if (current != null && isFresh(current) && isCompatibleWithQuota(current, useAccount2)) {
                    return@launch
                }
                getOrStartFetchDeferred(appCtx, useAccount2).await()
            } catch (e: Exception) {
                Log.e(TAG, "Errore durante pre-caricamento ICE (${e.javaClass.simpleName})")
            }
        }
    }

    fun checkAndManageUsage(context: Context): Boolean {
        val prefs = SecurePrefs.get(context)
        val currentMonth = SimpleDateFormat("yyyy-MM", Locale.US).format(Date())
        val savedMonth = prefs.getString("metered_account2_month", "")

        if (currentMonth != savedMonth) {
            prefs.edit().apply {
                putString("metered_account2_month", currentMonth)
                putLong("metered_account2_bytes", 0L)
                apply()
            }
            return true
        }

        val bytesUsed = prefs.getLong("metered_account2_bytes", 0L)
        return bytesUsed < LIMIT_BYTES
    }

    fun addBytesUsed(context: Context, bytes: Long) {
        val prefs = SecurePrefs.get(context)
        val currentMonth = SimpleDateFormat("yyyy-MM", Locale.US).format(Date())
        val savedMonth = prefs.getString("metered_account2_month", "")

        if (currentMonth == savedMonth) {
            val currentBytes = prefs.getLong("metered_account2_bytes", 0L)
            prefs.edit().putLong("metered_account2_bytes", currentBytes + bytes).apply()
        }
    }

    suspend fun fetchIceServers(context: Context, forceRefresh: Boolean = false): List<PeerConnection.IceServer> {
        val appCtx = context.applicationContext
        loadPersistentCacheIfNeeded(appCtx)
        val useAccount2 = checkAndManageUsage(appCtx)
        val current = cachedEntry

        if (!forceRefresh && current != null && isFresh(current) && isCompatibleWithQuota(current, useAccount2)) {
            setActiveCallApp(appCtx, current.appName)
            return current.servers
        }

        val deferred = getOrStartFetchDeferred(appCtx, useAccount2)
        val fetched = withTimeoutOrNull(CALL_FETCH_TIMEOUT_MS) {
            deferred.await()
        }
        if (fetched != null && fetched.servers.isNotEmpty()) {
            setActiveCallApp(appCtx, fetched.appName)
            return fetched.servers
        }

        val stale = cachedEntry
        if (stale != null && stale.servers.isNotEmpty() && isCompatibleWithQuota(stale, useAccount2)) {
            setActiveCallApp(appCtx, stale.appName)
            return stale.servers
        }

        setActiveCallApp(appCtx, "stun_only")
        return getPublicStunFallback()
    }

    /**
     * Recupera i server ICE/TURN tramite l'endpoint autenticato `api.php?action=get_turn_credentials`.
     * Nessuna chiave API Metered o credenziale TURN statica e' presente nel client Android.
     */
    private fun fetchIceServersInternal(context: Context, useAccount2: Boolean): IceCacheEntry? {
        val preferredApp = if (useAccount2) APP_FAST else APP_PRIMARY
        val body = FormBody.Builder()
            .add("action", "get_turn_credentials")
            .add("preferred_app", preferredApp)
            .build()

        val request = Request.Builder()
            .url("${ApiClient.BASE_URL}api.php")
            .post(body)
            .build()

        return try {
            client.newCall(request).execute().use { response ->
                if (!response.isSuccessful) {
                    Log.w(TAG, "get_turn_credentials fallito (HTTP ${response.code}).")
                    return null
                }
                val raw = response.body?.string() ?: return null
                val root = JSONObject(raw)
                if (root.optString("status") != "success") return null
                val data = root.optJSONObject("data") ?: return null
                val appName = data.optString("app_name", preferredApp).ifBlank { preferredApp }
                val iceArray = data.optJSONArray("ice_servers") ?: return null
                val iceJson = iceArray.toString()
                val iceServersList = parseIceServersJson(iceJson)
                if (iceServersList.isEmpty()) return null

                val nowMs = System.currentTimeMillis()
                val entry = IceCacheEntry(iceServersList, appName, nowMs)
                synchronized(cacheLock) {
                    cachedEntry = entry
                }
                SecurePrefs.get(context).edit()
                    .putString(PREF_ICE_CACHE_JSON, iceJson)
                    .putString(PREF_ICE_CACHE_APP, appName)
                    .putLong(PREF_ICE_CACHE_TS, nowMs)
                    .apply()
                entry
            }
        } catch (e: Exception) {
            Log.e(TAG, "Eccezione durante recupero credenziali TURN (${e.javaClass.simpleName})")
            null
        }
    }

    internal fun parseIceServersJson(json: String): List<PeerConnection.IceServer> {
        val servers = mutableListOf<PeerConnection.IceServer>()
        try {
            val jsonArray = JSONArray(json)
            for (i in 0 until jsonArray.length()) {
                val obj = jsonArray.getJSONObject(i)
                val rawUrls = obj.opt("urls")
                val urlsList = mutableListOf<String>()
                when (rawUrls) {
                    is JSONArray -> {
                        for (j in 0 until rawUrls.length()) {
                            val u = rawUrls.optString(j, "").trim()
                            if (u.isNotEmpty()) urlsList.add(u)
                        }
                    }
                    is String -> {
                        val u = rawUrls.trim()
                        if (u.isNotEmpty()) urlsList.add(u)
                    }
                }
                if (urlsList.isEmpty()) continue

                val username = if (obj.isNull("username")) "" else obj.optString("username", "")
                val credential = if (obj.isNull("credential")) "" else obj.optString("credential", "")

                val builder = PeerConnection.IceServer.builder(urlsList)
                if (username.isNotEmpty() && credential.isNotEmpty()) {
                    builder.setUsername(username)
                    builder.setPassword(credential)
                }
                servers.add(builder.createIceServer())
            }
        } catch (e: Exception) {
            Log.e(TAG, "Errore di parsing dei server ICE (${e.javaClass.simpleName})")
        }
        return servers
    }

    private fun getPublicStunFallback(): List<PeerConnection.IceServer> {
        return listOf(PeerConnection.IceServer.builder(PUBLIC_STUN_URL).createIceServer())
    }
}
