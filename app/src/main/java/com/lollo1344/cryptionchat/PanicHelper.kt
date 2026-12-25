package com.lollo1344.cryptionchat

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.widget.Toast
import androidx.security.crypto.MasterKey
import java.io.File
import java.io.RandomAccessFile
import java.security.KeyStore
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64
import javax.crypto.SecretKeyFactory
import javax.crypto.spec.PBEKeySpec
import kotlin.system.exitProcess

object PanicHelper {

    private const val TAG = "PanicHelper"
    private const val PANIC_CODE_KEY = "user_panic_code_hash"
    private const val REMOTE_KILL_HASH_KEY = "remote_kill_code_hash"
    private const val LEGACY_REMOTE_KILL_KEY = "remote_kill_code"
    private const val LEGACY_HASH_PREFIX = "SHA256:"
    private const val PBKDF2_PREFIX = "PBKDF2:"
    private const val PBKDF2_ITERATIONS = 120_000
    private const val PBKDF2_KEY_BITS = 256
    private const val SALT_BYTES = 16

    internal fun hashSecretPbkdf2(secret: String, salt: ByteArray = ByteArray(SALT_BYTES).also { SecureRandom().nextBytes(it) }): String {
        val spec = PBEKeySpec(secret.toCharArray(), salt, PBKDF2_ITERATIONS, PBKDF2_KEY_BITS)
        return try {
            val factory = SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256")
            val derived = factory.generateSecret(spec).encoded
            val saltB64 = Base64.getEncoder().encodeToString(salt)
            val hashB64 = Base64.getEncoder().encodeToString(derived)
            derived.fill(0)
            "$PBKDF2_PREFIX$PBKDF2_ITERATIONS:$saltB64:$hashB64"
        } finally {
            spec.clearPassword()
        }
    }

    private fun hashLegacyPanicCode(code: String): String {
        val md = MessageDigest.getInstance("SHA-256")
        val digest = md.digest(("CryptionChat-Panic-v1:" + code).toByteArray(Charsets.UTF_8))
        return LEGACY_HASH_PREFIX + digest.joinToString("") { "%02x".format(it) }
    }

    internal fun verifyStoredSecret(input: String, stored: String?): Boolean {
        if (stored.isNullOrBlank()) return false
        return when {
            stored.startsWith(PBKDF2_PREFIX) -> {
                val parts = stored.removePrefix(PBKDF2_PREFIX).split(":")
                if (parts.size != 3) return false
                val iterations = parts[0].toIntOrNull()?.takeIf { it in 10_000..1_000_000 } ?: return false
                val salt = try { Base64.getDecoder().decode(parts[1]) } catch (_: Exception) { return false }
                val expected = try { Base64.getDecoder().decode(parts[2]) } catch (_: Exception) { return false }
                val spec = PBEKeySpec(input.toCharArray(), salt, iterations, expected.size * 8)
                try {
                    val factory = SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256")
                    val actual = factory.generateSecret(spec).encoded
                    val matched = MessageDigest.isEqual(expected, actual)
                    actual.fill(0)
                    matched
                } catch (_: Exception) {
                    false
                } finally {
                    spec.clearPassword()
                }
            }
            stored.startsWith(LEGACY_HASH_PREFIX) -> {
                val expectedBytes = stored.toByteArray(Charsets.UTF_8)
                val actualBytes = hashLegacyPanicCode(input).toByteArray(Charsets.UTF_8)
                MessageDigest.isEqual(expectedBytes, actualBytes)
            }
            else -> {
                MessageDigest.isEqual(
                    stored.toByteArray(Charsets.UTF_8),
                    input.toByteArray(Charsets.UTF_8)
                )
            }
        }
    }

    fun setPanicCode(context: Context, code: String) {
        if (code.isBlank()) {
            SecurePrefs.get(context).edit().remove(PANIC_CODE_KEY).apply()
        } else {
            SecurePrefs.get(context).edit().putString(PANIC_CODE_KEY, hashSecretPbkdf2(code)).apply()
        }
    }

    fun getPanicCode(context: Context): String? {
        return SecurePrefs.get(context).getString(PANIC_CODE_KEY, null)
    }

    fun setRemoteKillCode(context: Context, code: String) {
        val editor = SecurePrefs.get(context).edit()
        editor.remove(LEGACY_REMOTE_KILL_KEY)
        if (code.isBlank()) {
            editor.remove(REMOTE_KILL_HASH_KEY)
        } else {
            editor.putString(REMOTE_KILL_HASH_KEY, hashSecretPbkdf2(code.trim()))
        }
        editor.apply()
    }

    fun hasRemoteKillCode(context: Context): Boolean {
        val prefs = SecurePrefs.get(context)
        return !prefs.getString(REMOTE_KILL_HASH_KEY, null).isNullOrBlank() ||
            !prefs.getString(LEGACY_REMOTE_KILL_KEY, null).isNullOrBlank()
    }

    fun getStoredRemoteKillCodeOrHash(context: Context): String? {
        val prefs = SecurePrefs.get(context)
        return prefs.getString(REMOTE_KILL_HASH_KEY, null)?.takeIf { it.isNotBlank() }
            ?: prefs.getString(LEGACY_REMOTE_KILL_KEY, null)?.takeIf { it.isNotBlank() }
    }

    fun isPanicTriggered(context: Context, input: String): Boolean {
        val storedCode = getPanicCode(context) ?: return false
        return verifyStoredSecret(input, storedCode)
    }

    fun executePanicProtocol(context: Context) {
        val appContext = context.applicationContext
        Log.e(TAG, "!!! PANIC PROTOCOL INITIATED !!!")

        Thread {
            try {
                val prefs = SecurePrefs.get(appContext)
                val userId = prefs.getInt("user_id", -1)
                val deleteAccount = prefs.getBoolean("panic_delete_account", false)

                // 1. Chiamata al server (sincrona)
                if (userId != -1) {
                    try {
                        val response = ApiClient.instance.executeServerPanic(
                            userId = userId,
                            deleteAccount = deleteAccount
                        ).execute()

                        if (!response.isSuccessful) {
                            Log.e(TAG, "Server Panic fallito. Status: ${response.code()}")
                        }
                    } catch (e: Exception) {
                        Log.e(TAG, "Errore di rete durante invio Panic al server", e)
                    }
                }

                // 2. Ferma servizi in background e code di invio
                try { ServiceScheduler.stopServiceAndWatchdog(appContext) } catch (_: Exception) {}
                try { BackgroundUploadManager.cancelAllUploads(appContext) } catch (_: Exception) {}
                try { PendingMessageManager.wipeAll(appContext) } catch (_: Exception) {}

                // 2.5 Pulisce sessioni Double Ratchet, Sender Keys, Identity Keys, Orchestrator e cache RAM
                try { E2eeSessionOrchestrator.clearAllRuntimeCaches() } catch (_: Throwable) {}
                try { DoubleRatchetHelper.clearAll() } catch (_: Exception) {}
                try { SenderKeyHelper.clearAll() } catch (_: Exception) {}
                try { IdentityKeyManager.clearAll(appContext) } catch (_: Exception) {}
                try { MeteredcaManager.clearCache() } catch (_: Throwable) {}

                // 3. Chiude e sovrascrive PRIMA il database SQLCipher (senza mai chiamare getInstance())
                //    e tutti i file locali/cache/modelli/aggiornamenti prima di toccare SecurePrefs.
                try { AppDatabase.closeIfOpenAndDelete(appContext) } catch (_: Throwable) {}
                try { deleteRecursive(appContext.cacheDir) } catch (_: Exception) {}
                try { deleteRecursive(appContext.filesDir) } catch (_: Exception) {}
                try { appContext.getExternalFilesDir(null)?.let { deleteRecursive(it) } } catch (_: Exception) {}

                // 4. Solo dopo aver eliminato DB e file, pulisce ed elimina fisicamente SecurePrefs, Tink keyset e MasterKey
                try { prefs.edit().clear().commit() } catch (_: Exception) {}
                deletePrefsAndKeystoreMaterial(appContext)
                SecurePrefs.resetInstanceForPanic()

                // 5. Mostra Toast se possibile
                Handler(Looper.getMainLooper()).post {
                    try {
                        Toast.makeText(appContext, appContext.getString(R.string.panic_executed), Toast.LENGTH_LONG).show()
                    } catch (_: Exception) {}
                }

                // 6. Termina il processo
                Thread.sleep(500)
                android.os.Process.killProcess(android.os.Process.myPid())
                exitProcess(0)

            } catch (e: Exception) {
                Log.e(TAG, "Errore critico durante panic wipe", e)
                android.os.Process.killProcess(android.os.Process.myPid())
                exitProcess(0)
            }
        }.start()
    }

    private fun deletePrefsAndKeystoreMaterial(context: Context) {
        val prefsNames = listOf(
            SecurePrefs.SECURE_PREFS_NAME,
            SecurePrefs.TINK_KEYSET_NAME,
            "CryptionChatPrefs"
        )
        for (name in prefsNames) {
            try {
                context.getSharedPreferences(name, Context.MODE_PRIVATE).edit().clear().commit()
            } catch (_: Exception) {}
            try {
                context.deleteSharedPreferences(name)
            } catch (_: Exception) {}
            try {
                val base = File(context.applicationInfo.dataDir, "shared_prefs")
                listOf(".xml", ".bak").forEach { ext ->
                    val f = File(base, "$name$ext")
                    if (f.exists()) secureDelete(f)
                }
            } catch (_: Exception) {}
        }

        try {
            val keyStore = KeyStore.getInstance("AndroidKeyStore")
            keyStore.load(null)
            listOf(
                MasterKey.DEFAULT_MASTER_KEY_ALIAS,
                "_androidx_security_master_key_"
            ).forEach { alias ->
                if (keyStore.containsAlias(alias)) {
                    keyStore.deleteEntry(alias)
                }
            }
        } catch (_: Exception) {}
    }

    /**
     * Valida il messaggio decifrato contro il remote kill code (hash PBKDF2, legacy SHA256 o legacy plaintext).
     * Utilizza confronto exact case-sensitive in tempo costante sul prefisso esatto del comando.
     * Mantiene la firma compatibile con ChatActivity e NotificationService.
     */
    fun parseRemoteKillSuffix(
        decryptedText: String?,
        remoteKillCode: String?,
        senderUserId: Int? = null,
        myUserId: Int? = null
    ): String? {
        if (senderUserId != null && myUserId != null && senderUserId == myUserId) return null
        val storedKill = remoteKillCode?.trim()
        if (storedKill.isNullOrBlank()) return null
        val decText = decryptedText?.trim() ?: return null
        if (decText.isEmpty()) return null

        val knownSuffixes = listOf("", "/off", "/reboot", "/uninstall")
        var matchedSuffix: String? = null
        for (candidateSuffix in knownSuffixes) {
            val candidateCode = if (candidateSuffix.isEmpty()) {
                decText
            } else {
                if (!decText.endsWith(candidateSuffix, ignoreCase = false)) continue
                decText.substring(0, decText.length - candidateSuffix.length).trimEnd()
            }
            if (candidateCode.isEmpty()) continue
            val isMatch = if (storedKill.startsWith(PBKDF2_PREFIX) || storedKill.startsWith(LEGACY_HASH_PREFIX)) {
                verifyStoredSecret(candidateCode, storedKill)
            } else {
                MessageDigest.isEqual(
                    storedKill.toByteArray(Charsets.UTF_8),
                    candidateCode.toByteArray(Charsets.UTF_8)
                )
            }
            if (isMatch) {
                matchedSuffix = candidateSuffix
            }
        }
        return matchedSuffix
    }

    fun secureDelete(file: File): Boolean {
        return try {
            if (!file.exists()) return true
            if (file.isDirectory) {
                return deleteRecursive(file)
            }
            val length = file.length()
            if (length > 0) {
                RandomAccessFile(file, "rws").use { raf ->
                    raf.seek(0)
                    val buffer = ByteArray(4096)
                    var written: Long = 0
                    while (written < length) {
                        val toWrite = minOf(buffer.size.toLong(), length - written).toInt()
                        raf.write(buffer, 0, toWrite)
                        written += toWrite
                    }
                }
            }
            file.delete()
        } catch (e: Exception) {
            Log.e(TAG, "Errore durante secureDelete del file: ${file.name}", e)
            file.delete()
        }
    }

    private fun deleteRecursive(fileOrDirectory: File): Boolean {
        if (fileOrDirectory.isDirectory) {
            fileOrDirectory.listFiles()?.forEach { child ->
                if (child.isDirectory) {
                    deleteRecursive(child)
                } else {
                    secureDelete(child)
                }
            }
            return fileOrDirectory.delete()
        }
        return secureDelete(fileOrDirectory)
    }
}
