package com.lollo1344.cryptionchat

import android.content.Context
import android.content.SharedPreferences
import android.util.Log
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import java.io.File
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArraySet
import java.util.concurrent.atomic.AtomicBoolean

object SecurePrefs {

    private const val TAG = "SecurePrefs"
    private const val PREFS_FILENAME = "cryptionchat_secure_prefs"
    private val RETRY_BACKOFF_MS = longArrayOf(50L, 150L, 300L)

    @Volatile
    private var sharedPreferencesInstance: SharedPreferences? = null
    private val usingInMemoryFallback = AtomicBoolean(false)
    private val hadEncryptedFileBeforeFallback = AtomicBoolean(false)

    /**
     * Ritorna true se SecurePrefs non e' riuscito ad aprire EncryptedSharedPreferences
     * e sta operando con il vault temporaneo solo in RAM (nessun segreto salvato su disco).
     */
    fun isUsingInMemoryFallback(): Boolean = usingInMemoryFallback.get()

    /**
     * Ritorna true se il fallback in RAM e' avvenuto mentre esisteva gia' un file
     * cryptionchat_secure_prefs.xml cifrato su disco (impossibile sapere se Tor/biometria erano attivi).
     */
    fun isFallbackWithExistingPrefsOnDisk(): Boolean =
        usingInMemoryFallback.get() && hadEncryptedFileBeforeFallback.get()

    fun get(context: Context): SharedPreferences {
        val current = sharedPreferencesInstance
        if (current != null && !usingInMemoryFallback.get()) {
            return current
        }
        return synchronized(this) {
            val existing = sharedPreferencesInstance
            if (existing != null && !usingInMemoryFallback.get()) {
                return@synchronized existing
            }
            val opened = createSecurePrefs(context.applicationContext)
            sharedPreferencesInstance = opened
            opened
        }
    }

    /**
     * Espone il nome file delle preferenze cifrate e del keyset Tink solo per wipe esplicito (Panic).
     */
    internal const val SECURE_PREFS_NAME = PREFS_FILENAME
    internal const val TINK_KEYSET_NAME = "__androidx_security_crypto_encrypted_shared_preferences_keyset__"

    private fun openEncryptedPrefs(context: Context): SharedPreferences {
        val masterKey = MasterKey.Builder(context)
            .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
            .build()

        return EncryptedSharedPreferences.create(
            context,
            PREFS_FILENAME,
            masterKey,
            EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
            EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM
        )
    }

    private fun hasExistingSecurePrefsFile(context: Context): Boolean {
        return try {
            val prefsFile = File(context.applicationInfo.dataDir, "shared_prefs/$PREFS_FILENAME.xml")
            prefsFile.exists() && prefsFile.length() > 0L
        } catch (_: Exception) {
            false
        }
    }

    @Synchronized
    private fun createSecurePrefs(context: Context): SharedPreferences {
        var lastError: Exception? = null
        try {
            val prefs = openEncryptedPrefs(context)
            usingInMemoryFallback.set(false)
            hadEncryptedFileBeforeFallback.set(false)
            return prefs
        } catch (e: Exception) {
            lastError = e
        }

        // Retry limitato con backoff per errori transitori Keystore/concorrenza
        // senza distruggere mai DB SQLCipher, Tink keyset o chiavi utente.
        for (delayMs in RETRY_BACKOFF_MS) {
            try {
                Thread.sleep(delayMs)
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
                break
            }
            try {
                val prefs = openEncryptedPrefs(context)
                usingInMemoryFallback.set(false)
                hadEncryptedFileBeforeFallback.set(false)
                return prefs
            } catch (e: Exception) {
                lastError = e
            }
        }

        val existingFile = hasExistingSecurePrefsFile(context)
        hadEncryptedFileBeforeFallback.set(existingFile)
        usingInMemoryFallback.set(true)
        Log.e(
            TAG,
            "Impossibile aprire EncryptedSharedPreferences (existingOnDisk=$existingFile). Fallback sicuro solo in RAM senza wipe distruttivo.",
            lastError
        )
        try {
            BugReporter.sendAutoReport(
                context = context,
                errorTag = "PREFS_KEYSTORE_UNAVAILABLE",
                message = "EncryptedSharedPreferences temporaneamente non disponibile (existingOnDisk=$existingFile). Nessun wipe distruttivo eseguito.",
                throwable = lastError
            )
        } catch (_: Exception) {
        }

        val existing = sharedPreferencesInstance
        return if (existing is InMemorySharedPreferences) existing else InMemorySharedPreferences()
    }

    internal fun resetInstanceForPanic() {
        synchronized(this) {
            (sharedPreferencesInstance as? InMemorySharedPreferences)?.clearImmediate()
            sharedPreferencesInstance = null
            usingInMemoryFallback.set(false)
            hadEncryptedFileBeforeFallback.set(false)
        }
    }

    private class InMemorySharedPreferences : SharedPreferences {
        private val data = ConcurrentHashMap<String, Any?>()
        private val listeners = CopyOnWriteArraySet<SharedPreferences.OnSharedPreferenceChangeListener>()

        fun clearImmediate() {
            data.clear()
        }

        override fun getAll(): MutableMap<String, *> = HashMap(data)
        override fun getString(key: String?, defValue: String?): String? = (data[key] as? String) ?: defValue
        @Suppress("UNCHECKED_CAST")
        override fun getStringSet(key: String?, defValues: MutableSet<String>?): MutableSet<String>? =
            (data[key] as? Set<String>)?.toMutableSet() ?: defValues
        override fun getInt(key: String?, defValue: Int): Int = (data[key] as? Int) ?: defValue
        override fun getLong(key: String?, defValue: Long): Long = (data[key] as? Long) ?: defValue
        override fun getFloat(key: String?, defValue: Float): Float = (data[key] as? Float) ?: defValue
        override fun getBoolean(key: String?, defValue: Boolean): Boolean = (data[key] as? Boolean) ?: defValue
        override fun contains(key: String?): Boolean = key != null && data.containsKey(key)

        override fun edit(): SharedPreferences.Editor = object : SharedPreferences.Editor {
            private val pending = HashMap<String, Any?>()
            private var clearAll = false

            override fun putString(key: String?, value: String?): SharedPreferences.Editor {
                if (key != null) pending[key] = value
                return this
            }

            override fun putStringSet(key: String?, values: MutableSet<String>?): SharedPreferences.Editor {
                if (key != null) pending[key] = values?.toSet()
                return this
            }

            override fun putInt(key: String?, value: Int): SharedPreferences.Editor {
                if (key != null) pending[key] = value
                return this
            }

            override fun putLong(key: String?, value: Long): SharedPreferences.Editor {
                if (key != null) pending[key] = value
                return this
            }

            override fun putFloat(key: String?, value: Float): SharedPreferences.Editor {
                if (key != null) pending[key] = value
                return this
            }

            override fun putBoolean(key: String?, value: Boolean): SharedPreferences.Editor {
                if (key != null) pending[key] = value
                return this
            }

            override fun remove(key: String?): SharedPreferences.Editor {
                if (key != null) pending[key] = null
                return this
            }

            override fun clear(): SharedPreferences.Editor {
                clearAll = true
                return this
            }

            override fun commit(): Boolean {
                apply()
                return true
            }

            override fun apply() {
                if (clearAll) {
                    data.clear()
                }
                for ((k, v) in pending) {
                    if (v == null) data.remove(k) else data[k] = v
                    listeners.forEach { it.onSharedPreferenceChanged(this@InMemorySharedPreferences, k) }
                }
            }
        }

        override fun registerOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener?) {
            if (listener != null) listeners.add(listener)
        }

        override fun unregisterOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener?) {
            if (listener != null) listeners.remove(listener)
        }
    }
}
