package com.lollo1344.cryptionchat

import android.content.Context
import android.util.Log
import com.google.gson.Gson
import com.google.gson.annotations.SerializedName
import java.security.KeyFactory
import java.security.spec.PKCS8EncodedKeySpec
import java.security.spec.X509EncodedKeySpec
import java.util.Base64
import java.util.concurrent.ConcurrentHashMap

/**
 * Gestisce Identity Keys persistenti (IK_sign + IK_dh), Signed PreKeys (SPK con rotazione
 * ogni 14 giorni e grazia per la precedente), batch di 50 One-Time PreKeys (OPK) monouso
 * e pinning TOFU fail-closed in `trusted_identities`.
 */
object IdentityKeyManager {

    private const val TAG = "IdentityKeyManager"
    const val SPK_ROTATION_INTERVAL_MS = 14L * 24L * 60L * 60L * 1000L
    const val DEFAULT_OPK_BATCH_SIZE = 50
    const val LOW_OPK_THRESHOLD = 15
    const val MIN_VALID_OPK_ID = 1_000_000_000
    private const val MIN_VALID_PROD_SPK_ID = 10_000_000
    private const val MAX_SPK_HISTORY = 30
    private const val MAX_ARCHIVED_OPKS = 250
    private const val MAX_SPK_HISTORY_AGE_MS = 30L * 24L * 60L * 60L * 1000L
    private const val MAX_OPK_ARCHIVE_AGE_MS = 30L * 24L * 60L * 60L * 1000L
    private const val MAX_REJECTED_PEER_KEYS = 10

    private const val KEY_ACTIVE_USER_ID = "ikm_active_user_id"

    private val gson = Gson()
    private val lock = Any()

    interface KeyStorage {
        fun getString(key: String): String?
        fun putString(key: String, value: String)
        fun getInt(key: String, defaultValue: Int): Int
        fun putInt(key: String, value: Int)
        fun getLong(key: String, defaultValue: Long): Long
        fun putLong(key: String, value: Long)
        fun remove(key: String)
        fun clearAll()
    }

    interface TrustedIdentityStore {
        fun getByPeerId(peerUserId: Int): TrustedIdentityEntity?
        fun getByPeerAndDevice(peerUserId: Int, deviceNum: Int): TrustedIdentityEntity? =
            if (deviceNum <= 1) getByPeerId(peerUserId) else null
        fun getAllForPeer(peerUserId: Int): List<TrustedIdentityEntity> =
            listOfNotNull(getByPeerId(peerUserId))
        fun getAll(): List<TrustedIdentityEntity>
        fun upsert(entity: TrustedIdentityEntity)
        fun updateTrustState(peerUserId: Int, trustState: String, verifiedAt: Long?)
        fun updateTrustStateForDevice(peerUserId: Int, deviceNum: Int, trustState: String, verifiedAt: Long?) {
            if (deviceNum <= 1) updateTrustState(peerUserId, trustState, verifiedAt)
        }
        fun deleteByPeerId(peerUserId: Int)
        fun deleteByPeerAndDevice(peerUserId: Int, deviceNum: Int) {
            if (deviceNum <= 1) deleteByPeerId(peerUserId)
        }
        fun clearAll()
    }

    class InMemoryKeyStorage : KeyStorage {
        private val map = ConcurrentHashMap<String, Any>()
        override fun getString(key: String): String? = map[key] as? String
        override fun putString(key: String, value: String) { map[key] = value }
        override fun getInt(key: String, defaultValue: Int): Int = (map[key] as? Int) ?: defaultValue
        override fun putInt(key: String, value: Int) { map[key] = value }
        override fun getLong(key: String, defaultValue: Long): Long = (map[key] as? Long) ?: defaultValue
        override fun putLong(key: String, value: Long) { map[key] = value }
        override fun remove(key: String) { map.remove(key) }
        override fun clearAll() { map.clear() }
    }

    class InMemoryTrustedIdentityStore : TrustedIdentityStore {
        private val map = ConcurrentHashMap<String, TrustedIdentityEntity>()
        private fun k(peerUserId: Int, deviceNum: Int) = "${peerUserId}_$deviceNum"
        override fun getByPeerId(peerUserId: Int): TrustedIdentityEntity? =
            map[k(peerUserId, 1)] ?: map.values.filter { it.peerUserId == peerUserId }.minByOrNull { it.deviceNum }
        override fun getByPeerAndDevice(peerUserId: Int, deviceNum: Int): TrustedIdentityEntity? =
            map[k(peerUserId, deviceNum.coerceAtLeast(1))]
        override fun getAllForPeer(peerUserId: Int): List<TrustedIdentityEntity> =
            map.values.filter { it.peerUserId == peerUserId }.sortedBy { it.deviceNum }
        override fun getAll(): List<TrustedIdentityEntity> =
            map.values.sortedWith(compareBy<TrustedIdentityEntity> { it.peerUserId }.thenBy { it.deviceNum })
        override fun upsert(entity: TrustedIdentityEntity) {
            map[k(entity.peerUserId, entity.deviceNum.coerceAtLeast(1))] = entity
        }
        override fun updateTrustState(peerUserId: Int, trustState: String, verifiedAt: Long?) {
            updateTrustStateForDevice(peerUserId, 1, trustState, verifiedAt)
        }
        override fun updateTrustStateForDevice(peerUserId: Int, deviceNum: Int, trustState: String, verifiedAt: Long?) {
            val key = k(peerUserId, deviceNum.coerceAtLeast(1))
            val current = map[key] ?: return
            map[key] = current.copy(trustState = trustState, verifiedAt = verifiedAt)
        }
        override fun deleteByPeerId(peerUserId: Int) {
            map.entries.removeIf { it.value.peerUserId == peerUserId }
        }
        override fun deleteByPeerAndDevice(peerUserId: Int, deviceNum: Int) {
            map.remove(k(peerUserId, deviceNum.coerceAtLeast(1)))
        }
        override fun clearAll() { map.clear() }
    }

    private class AndroidSecurePrefsStorage(context: Context) : KeyStorage {
        private val appContext = context.applicationContext

        override fun getString(key: String): String? = try {
            SecurePrefs.get(appContext).getString(key, null)
        } catch (e: Exception) {
            logError("Errore lettura KeyStorage", e)
            null
        }

        override fun putString(key: String, value: String) {
            try {
                SecurePrefs.get(appContext).edit().putString(key, value).commit()
            } catch (e: Exception) {
                logError("Errore scrittura KeyStorage", e)
            }
        }

        override fun getInt(key: String, defaultValue: Int): Int = try {
            SecurePrefs.get(appContext).getInt(key, defaultValue)
        } catch (e: Exception) {
            logError("Errore lettura Int KeyStorage", e)
            defaultValue
        }

        override fun putInt(key: String, value: Int) {
            try {
                SecurePrefs.get(appContext).edit().putInt(key, value).commit()
            } catch (e: Exception) {
                logError("Errore scrittura Int KeyStorage", e)
            }
        }

        override fun getLong(key: String, defaultValue: Long): Long = try {
            SecurePrefs.get(appContext).getLong(key, defaultValue)
        } catch (e: Exception) {
            logError("Errore lettura Long KeyStorage", e)
            defaultValue
        }

        override fun putLong(key: String, value: Long) {
            try {
                SecurePrefs.get(appContext).edit().putLong(key, value).commit()
            } catch (e: Exception) {
                logError("Errore scrittura Long KeyStorage", e)
            }
        }

        override fun remove(key: String) {
            try {
                SecurePrefs.get(appContext).edit().remove(key).commit()
            } catch (e: Exception) {
                logError("Errore rimozione KeyStorage", e)
            }
        }

        override fun clearAll() {
            try {
                val prefs = SecurePrefs.get(appContext)
                val editor = prefs.edit()
                prefs.all.keys.filter { it.startsWith("ikm_") }.forEach { editor.remove(it) }
                editor.commit()
            } catch (e: Exception) {
                logError("Errore pulizia KeyStorage", e)
            }
        }
    }

    private class AndroidRoomTrustedIdentityStore(context: Context) : TrustedIdentityStore {
        private val appContext = context.applicationContext

        override fun getByPeerId(peerUserId: Int): TrustedIdentityEntity? = try {
            AppDatabase.getInstance(appContext).trustedIdentityDao().getByPeerIdSync(peerUserId)
        } catch (e: Exception) {
            logError("Errore lettura trusted_identities", e)
            null
        }

        override fun getByPeerAndDevice(peerUserId: Int, deviceNum: Int): TrustedIdentityEntity? = try {
            AppDatabase.getInstance(appContext).trustedIdentityDao().getByPeerAndDeviceSync(peerUserId, deviceNum.coerceAtLeast(1))
        } catch (e: Exception) {
            logError("Errore lettura trusted_identities per dispositivo", e)
            null
        }

        override fun getAllForPeer(peerUserId: Int): List<TrustedIdentityEntity> = try {
            AppDatabase.getInstance(appContext).trustedIdentityDao().getAllForPeerSync(peerUserId)
        } catch (e: Exception) {
            logError("Errore lista trusted_identities per peer", e)
            emptyList()
        }

        override fun getAll(): List<TrustedIdentityEntity> = try {
            AppDatabase.getInstance(appContext).trustedIdentityDao().getAllSync()
        } catch (e: Exception) {
            logError("Errore lista trusted_identities", e)
            emptyList()
        }

        override fun upsert(entity: TrustedIdentityEntity) {
            try {
                AppDatabase.getInstance(appContext).trustedIdentityDao().upsertSync(entity)
            } catch (e: Exception) {
                logError("Errore upsert trusted_identities", e)
            }
        }

        override fun updateTrustState(peerUserId: Int, trustState: String, verifiedAt: Long?) {
            updateTrustStateForDevice(peerUserId, 1, trustState, verifiedAt)
        }

        override fun updateTrustStateForDevice(peerUserId: Int, deviceNum: Int, trustState: String, verifiedAt: Long?) {
            try {
                AppDatabase.getInstance(appContext).trustedIdentityDao().updateTrustStateForDeviceSync(peerUserId, deviceNum.coerceAtLeast(1), trustState, verifiedAt)
            } catch (e: Exception) {
                logError("Errore aggiornamento stato trusted_identities", e)
            }
        }

        override fun deleteByPeerId(peerUserId: Int) {
            try {
                AppDatabase.getInstance(appContext).trustedIdentityDao().deleteByPeerIdSync(peerUserId)
            } catch (e: Exception) {
                logError("Errore eliminazione trusted_identities", e)
            }
        }

        override fun deleteByPeerAndDevice(peerUserId: Int, deviceNum: Int) {
            try {
                AppDatabase.getInstance(appContext).trustedIdentityDao().deleteByPeerAndDeviceSync(peerUserId, deviceNum.coerceAtLeast(1))
            } catch (e: Exception) {
                logError("Errore eliminazione trusted_identities per dispositivo", e)
            }
        }

        override fun clearAll() {
            try {
                AppDatabase.getInstance(appContext).trustedIdentityDao().clearAllSync()
            } catch (e: Exception) {
                logError("Errore pulizia trusted_identities", e)
            }
        }
    }

    data class LocalIdentityKeys(
        @SerializedName("user_id") val userId: Int,
        @SerializedName("ik_sign_priv") val ikSignPrivB64: String,
        @SerializedName("ik_sign_pub") val ikSignPubB64: String,
        @SerializedName("ik_dh_priv") val ikDhPrivB64: String,
        @SerializedName("ik_dh_pub") val ikDhPubB64: String,
        @SerializedName("ik_dh_sig") val ikDhSigB64: String,
        @SerializedName("ik_dh_sig_v2") val ikDhSigV2B64: String? = null
    )

    data class SignedPreKeyRecord(
        @SerializedName("spk_id") val spkId: Int,
        @SerializedName("priv") val privB64: String,
        @SerializedName("pub") val pubB64: String,
        @SerializedName("sig") val sigB64: String,
        @SerializedName("created_at") val createdAt: Long
    )

    data class OneTimePreKeyRecord(
        @SerializedName("opk_id") val opkId: Int,
        @SerializedName("priv") val privB64: String,
        @SerializedName("pub") val pubB64: String,
        @SerializedName("archived_at") val archivedAt: Long = 0L
    )

    data class OneTimePreKeyUploadDto(
        @SerializedName("opk_id") val opkId: Int,
        @SerializedName("opk_pub") val opkPub: String
    )

    private data class OpkStoreWrapper(
        @SerializedName("next_opk_id") var nextOpkId: Int = 1,
        @SerializedName("keys") val keys: MutableMap<Int, OneTimePreKeyRecord> = mutableMapOf()
    )

    private data class PendingOpkBatchWrapper(
        @SerializedName("keys") val keys: MutableList<OneTimePreKeyRecord> = mutableListOf()
    )

    private data class RejectedKeyListWrapper(
        @SerializedName("hashes") val hashes: MutableList<String> = mutableListOf()
    )

    private data class PreviousPeerKeyRecord(
        @SerializedName("ik_sign") val ikSignPubB64: String,
        @SerializedName("ik_dh") val ikDhPubB64: String
    )

    private data class SpkHistoryWrapper(
        @SerializedName("records") val records: MutableMap<Int, SignedPreKeyRecord> = mutableMapOf()
    )

    data class LocalKeyBundleUpload(
        val userId: Int,
        val ikSignPubB64: String,
        val ikDhPubB64: String,
        val ikDhSigB64: String,
        val ikDhSigV2B64: String? = null,
        val spkId: Int,
        val spkPubB64: String,
        val spkSigB64: String,
        val spkCreatedAt: Long,
        val oneTimePreKeys: List<OneTimePreKeyRecord>,
        val opksJson: String
    )

    data class RemotePreKeyBundle(
        val userId: Int,
        val ikSignPubB64: String,
        val ikDhPubB64: String,
        val ikDhSigB64: String,
        val ikDhSigV2B64: String? = null,
        val spkId: Int,
        val spkPubB64: String,
        val spkSigB64: String,
        val spkCreatedAt: Long,
        val opkId: Int? = null,
        val opkPubB64: String? = null,
        val deviceNum: Int = 1,
        val authByDeviceNum: Int? = null,
        val authCertSig: String? = null,
        val authCertTs: Long? = null,
        val platform: String? = null,
        val isPrimary: Boolean? = null
    )

    data class TofuEvaluation(
        val peerUserId: Int,
        val trustState: String,
        val allowed: Boolean,
        val isFirstContact: Boolean,
        val keyChanged: Boolean,
        val fingerprintHex: String,
        val entity: TrustedIdentityEntity
    )

    @Volatile
    private var keyStorage: KeyStorage = InMemoryKeyStorage()

    @Volatile
    private var identityStore: TrustedIdentityStore = InMemoryTrustedIdentityStore()

    @Volatile
    private var isTestBackend: Boolean = false

    private val validatedIdentityTokens = ConcurrentHashMap<Int, String>()
    private val validatedSpkTokens = ConcurrentHashMap<Int, String>()
    private val SELF_TEST_PROBE = "CC-KEYPAIR-SELF-TEST-v1".toByteArray(Charsets.UTF_8)

    fun init(context: Context) {
        synchronized(lock) {
            val appCtx = context.applicationContext
            keyStorage = AndroidSecurePrefsStorage(appCtx)
            identityStore = AndroidRoomTrustedIdentityStore(appCtx)
            isTestBackend = false
        }
    }

    internal fun setStorageForTests(
        keyBackend: KeyStorage = InMemoryKeyStorage(),
        identityBackend: TrustedIdentityStore = InMemoryTrustedIdentityStore()
    ) {
        synchronized(lock) {
            keyStorage = keyBackend
            identityStore = identityBackend
            isTestBackend = true
            validatedIdentityTokens.clear()
            validatedSpkTokens.clear()
        }
    }

    private fun logError(message: String, t: Throwable? = null) {
        try {
            if (t != null) Log.e(TAG, message, t) else Log.e(TAG, message)
        } catch (_: Throwable) {
        }
    }

    private fun ensureAndroidStores(context: Context?) {
        if (context != null && !isTestBackend && keyStorage is InMemoryKeyStorage) {
            val appCtx = context.applicationContext
            keyStorage = AndroidSecurePrefsStorage(appCtx)
            identityStore = AndroidRoomTrustedIdentityStore(appCtx)
        }
    }

    private fun identityKeyPref(userId: Int) = "ikm_identity_$userId"
    private fun spkCurrentPref(userId: Int) = "ikm_spk_current_$userId"
    private fun spkPreviousPref(userId: Int) = "ikm_spk_prev_$userId"
    private fun spkHistoryPref(userId: Int) = "ikm_spk_history_$userId"
    private fun spkNextIdPref(userId: Int) = "ikm_spk_next_id_$userId"
    private fun opkStorePref(userId: Int) = "ikm_opk_store_$userId"
    private fun opkPendingPref(userId: Int) = "ikm_opk_pending_$userId"
    private fun opkArchivePref(userId: Int) = "ikm_opk_archive_$userId"
    private fun peerResolvedAtPref(peerUserId: Int, deviceNum: Int = 1) =
        if (deviceNum <= 1) "ikm_peer_resolved_at_$peerUserId" else "ikm_peer_resolved_at_${peerUserId}_d$deviceNum"
    private fun peerRejectedKeysPref(peerUserId: Int, deviceNum: Int = 1) =
        if (deviceNum <= 1) "ikm_peer_rejected_ik_$peerUserId" else "ikm_peer_rejected_ik_${peerUserId}_d$deviceNum"
    private fun peerPrevKeyPref(peerUserId: Int, deviceNum: Int = 1) =
        if (deviceNum <= 1) "ikm_peer_prev_ik_$peerUserId" else "ikm_peer_prev_ik_${peerUserId}_d$deviceNum"
    private fun myDeviceNumPref(userId: Int) = "ikm_my_device_num_$userId"
    private fun myIsPrimaryPref(userId: Int) = "ikm_my_is_primary_$userId"
    private fun myDeviceCertifiedPref(userId: Int) = "ikm_my_certified_$userId"

    fun getMyDeviceNum(context: Context? = null, userId: Int = 0): Int {
        synchronized(lock) {
            ensureAndroidStores(context)
            val uid = resolveUserId(userId.takeIf { it > 0 })
            if (uid <= 0) return 1
            return keyStorage.getInt(myDeviceNumPref(uid), 1).coerceAtLeast(1)
        }
    }

    fun setMyDeviceNum(context: Context? = null, userId: Int, deviceNum: Int) {
        if (userId <= 0 || deviceNum <= 0) return
        synchronized(lock) {
            ensureAndroidStores(context)
            keyStorage.putInt(myDeviceNumPref(userId), deviceNum)
        }
    }

    fun isMyDevicePrimary(context: Context? = null, userId: Int): Boolean {
        synchronized(lock) {
            ensureAndroidStores(context)
            return keyStorage.getInt(myIsPrimaryPref(userId), if (getMyDeviceNum(context, userId) == 1) 1 else 0) == 1
        }
    }

    fun setMyDevicePrimary(context: Context? = null, userId: Int, isPrimary: Boolean) {
        if (userId <= 0) return
        synchronized(lock) {
            ensureAndroidStores(context)
            keyStorage.putInt(myIsPrimaryPref(userId), if (isPrimary) 1 else 0)
        }
    }

    fun isMyDeviceCertified(context: Context? = null, userId: Int): Boolean {
        synchronized(lock) {
            ensureAndroidStores(context)
            return keyStorage.getInt(myDeviceCertifiedPref(userId), if (getMyDeviceNum(context, userId) == 1) 1 else 0) == 1
        }
    }

    fun setMyDeviceCertified(context: Context? = null, userId: Int, certified: Boolean) {
        if (userId <= 0) return
        synchronized(lock) {
            ensureAndroidStores(context)
            keyStorage.putInt(myDeviceCertifiedPref(userId), if (certified) 1 else 0)
        }
    }

    /**
     * Canonical payload for `CC-DEV-CERT-v1`: primary device's `IK_sign` certifies a sibling device's identity keys.
     */
    fun buildDeviceCertSignedData(
        userId: Int,
        deviceNum: Int,
        devIkSignPubB64: String,
        devIkDhPubB64: String,
        certTs: Long
    ): ByteArray =
        "CC-DEV-CERT-v1|$userId|$deviceNum|$devIkSignPubB64|$devIkDhPubB64|$certTs".toByteArray(Charsets.UTF_8)

    fun signDeviceCert(
        context: Context? = null,
        myUserId: Int,
        targetDeviceNum: Int,
        devIkSignPubB64: String,
        devIkDhPubB64: String,
        certTs: Long = System.currentTimeMillis()
    ): Pair<String, Long>? {
        if (myUserId <= 0 || targetDeviceNum <= 0) return null
        if (!isValidEcPublicKey(devIkSignPubB64) || !isValidEcPublicKey(devIkDhPubB64)) return null
        val myIdentity = ensureLocalIdentity(context, myUserId)
        val sig = EcdhHelper.signData(
            myIdentity.ikSignPrivB64,
            buildDeviceCertSignedData(myUserId, targetDeviceNum, devIkSignPubB64, devIkDhPubB64, certTs)
        ) ?: return null
        return Pair(sig, certTs)
    }

    fun verifyDeviceCert(
        userId: Int,
        deviceNum: Int,
        devIkSignPubB64: String,
        devIkDhPubB64: String,
        certTs: Long?,
        certSigB64: String?,
        primaryIkSignPubB64: String
    ): Boolean {
        if (userId <= 0 || deviceNum <= 0 || certTs == null || certTs <= 0L || certSigB64.isNullOrBlank()) return false
        if (!isValidEcPublicKey(devIkSignPubB64) || !isValidEcPublicKey(devIkDhPubB64) || !isValidEcPublicKey(primaryIkSignPubB64)) return false
        return EcdhHelper.verifySignature(
            pubB64 = primaryIkSignPubB64,
            dataBytes = buildDeviceCertSignedData(userId, deviceNum, devIkSignPubB64, devIkDhPubB64, certTs),
            sigB64 = certSigB64
        )
    }

    private fun peerIdentityHash(ikSignPubB64: String, ikDhPubB64: String): String =
        DoubleRatchetHelper.sha256Hex("$ikSignPubB64|$ikDhPubB64")

    fun clearRuntimeCaches() {
        validatedIdentityTokens.clear()
        validatedSpkTokens.clear()
    }

    private fun defaultInitialSpkId(): Int =
        (((System.currentTimeMillis() / 1000L) % 10_000_000L).toInt().coerceAtLeast(1) * 10) + 1

    private fun loadSpkHistory(userId: Int): SpkHistoryWrapper {
        val json = keyStorage.getString(spkHistoryPref(userId)) ?: return SpkHistoryWrapper()
        return try {
            gson.fromJson(json, SpkHistoryWrapper::class.java) ?: SpkHistoryWrapper()
        } catch (_: Exception) {
            SpkHistoryWrapper()
        }
    }

    private fun saveToSpkHistory(userId: Int, vararg records: SignedPreKeyRecord?) {
        val history = loadSpkHistory(userId)
        val now = System.currentTimeMillis()
        for (rec in records) {
            if (rec != null) {
                history.records[rec.spkId] = rec
            }
        }
        val activeIds = records.filterNotNull().map { it.spkId }.toSet()
        history.records.entries.removeIf { (id, rec) ->
            !activeIds.contains(id) && rec.createdAt > 0L && (now - rec.createdAt) > MAX_SPK_HISTORY_AGE_MS
        }
        if (history.records.size > MAX_SPK_HISTORY) {
            val toRemove = history.records.values
                .sortedWith(compareBy<SignedPreKeyRecord> { it.createdAt }.thenBy { it.spkId })
                .take(history.records.size - MAX_SPK_HISTORY)
            toRemove.forEach { history.records.remove(it.spkId) }
        }
        keyStorage.putString(spkHistoryPref(userId), gson.toJson(history))
    }

    private fun loadOpkArchive(userId: Int): OpkStoreWrapper {
        val json = keyStorage.getString(opkArchivePref(userId)) ?: return OpkStoreWrapper()
        val loaded = try {
            gson.fromJson(json, OpkStoreWrapper::class.java) ?: OpkStoreWrapper()
        } catch (_: Exception) {
            OpkStoreWrapper()
        }
        val now = System.currentTimeMillis()
        val removed = loaded.keys.entries.removeIf { (_, rec) ->
            rec.archivedAt > 0L && (now - rec.archivedAt) > MAX_OPK_ARCHIVE_AGE_MS
        }
        if (removed) {
            keyStorage.putString(opkArchivePref(userId), gson.toJson(loaded))
        }
        return loaded
    }

    private fun archiveOpks(userId: Int, records: Collection<OneTimePreKeyRecord>) {
        if (records.isEmpty()) return
        val now = System.currentTimeMillis()
        val archive = loadOpkArchive(userId)
        for (rec in records) {
            archive.keys[rec.opkId] = rec.copy(archivedAt = if (rec.archivedAt > 0L) rec.archivedAt else now)
        }
        archive.keys.entries.removeIf { (_, rec) ->
            rec.archivedAt > 0L && (now - rec.archivedAt) > MAX_OPK_ARCHIVE_AGE_MS
        }
        if (archive.keys.size > MAX_ARCHIVED_OPKS) {
            val toRemove = archive.keys.keys.sorted().take(archive.keys.size - MAX_ARCHIVED_OPKS)
            toRemove.forEach { archive.keys.remove(it) }
        }
        keyStorage.putString(opkArchivePref(userId), gson.toJson(archive))
    }

    private fun resolveUserId(userId: Int?): Int {
        if (userId != null && userId > 0) return userId
        return keyStorage.getInt(KEY_ACTIVE_USER_ID, 0)
    }

    private fun isValidEcPublicKey(pubB64: String): Boolean =
        EcdhHelper.isValidP256PublicKey(pubB64)

    private fun isValidEcPrivateKey(privB64: String): Boolean =
        EcdhHelper.isValidP256PrivateKey(privB64)

    private fun verifySignKeyPairMatch(privB64: String, pubB64: String): Boolean {
        if (!isValidEcPrivateKey(privB64) || !isValidEcPublicKey(pubB64)) return false
        val sig = EcdhHelper.signData(privB64, SELF_TEST_PROBE) ?: return false
        return EcdhHelper.verifySignature(pubB64, SELF_TEST_PROBE, sig)
    }

    private fun verifyDhKeyPairMatch(privB64: String, pubB64: String): Boolean {
        if (!isValidEcPrivateKey(privB64) || !isValidEcPublicKey(pubB64)) return false
        val refPair = EcdhHelper.generateKeyPair() ?: return true // avoid false corruption on transient provider error
        val s1 = EcdhHelper.computeRawSharedSecret(privB64, refPair.second) ?: return false
        val s2 = EcdhHelper.computeRawSharedSecret(refPair.first, pubB64) ?: run {
            s1.fill(0)
            return false
        }
        return try {
            java.security.MessageDigest.isEqual(s1, s2)
        } finally {
            s1.fill(0)
            s2.fill(0)
        }
    }

    private fun identityToken(id: LocalIdentityKeys): String =
        DoubleRatchetHelper.sha256Hex(
            "${id.userId}|${id.ikSignPrivB64}|${id.ikSignPubB64}|${id.ikDhPrivB64}|${id.ikDhPubB64}|${id.ikDhSigB64}|${id.ikDhSigV2B64 ?: ""}"
        )

    private fun spkToken(userId: Int, spk: SignedPreKeyRecord, ikSignPubB64: String): String =
        DoubleRatchetHelper.sha256Hex(
            "$userId|${spk.spkId}|${spk.privB64}|${spk.pubB64}|${spk.sigB64}|${spk.createdAt}|$ikSignPubB64"
        )

    private fun createFreshLocalIdentity(userId: Int): LocalIdentityKeys {
        val signPair = EcdhHelper.generateKeyPair()
            ?: throw IllegalStateException("Impossibile generare coppia IK_sign secp256r1")
        val dhPair = EcdhHelper.generateKeyPair()
            ?: throw IllegalStateException("Impossibile generare coppia IK_dh secp256r1")
        val ikDhSig = EcdhHelper.signData(signPair.first, buildIkDhSignedData(dhPair.second))
            ?: throw IllegalStateException("Impossibile firmare IK_dh con IK_sign")
        val ikDhSigV2 = EcdhHelper.signData(signPair.first, buildIkDhSignedDataV2(userId, dhPair.second))

        val created = LocalIdentityKeys(
            userId = userId,
            ikSignPrivB64 = signPair.first,
            ikSignPubB64 = signPair.second,
            ikDhPrivB64 = dhPair.first,
            ikDhPubB64 = dhPair.second,
            ikDhSigB64 = ikDhSig,
            ikDhSigV2B64 = ikDhSigV2
        )
        keyStorage.putString(identityKeyPref(userId), gson.toJson(created))
        validatedIdentityTokens[userId] = identityToken(created)
        validatedSpkTokens.remove(userId)
        return created
    }

    fun buildIkDhSignedData(ikDhPubB64: String): ByteArray {
        return "CC-IKDH-v1|$ikDhPubB64".toByteArray(Charsets.UTF_8)
    }

    fun buildIkDhSignedDataV2(userId: Int, ikDhPubB64: String): ByteArray {
        return "CC-IKDH-v2|$userId|$ikDhPubB64".toByteArray(Charsets.UTF_8)
    }

    /**
     * Backward-compatible IK_dh signature verification:
     * - If `ikDhSigV2B64` is present, strictly enforces `CC-IKDH-v2|$userId|$ikDhPubB64` (domain bound to userId).
     * - Otherwise falls back to legacy `CC-IKDH-v1|$ikDhPubB64` (for <=79.3 peers; bundle callers also check `spk_sig`).
     */
    fun verifyIkDhSignature(
        userId: Int,
        ikSignPubB64: String,
        ikDhPubB64: String,
        ikDhSigV1B64: String,
        ikDhSigV2B64: String? = null
    ): Boolean {
        if (userId <= 0 || !isValidEcPublicKey(ikSignPubB64) || !isValidEcPublicKey(ikDhPubB64)) return false
        if (!ikDhSigV2B64.isNullOrBlank()) {
            val v2Ok = EcdhHelper.verifySignature(
                pubB64 = ikSignPubB64,
                dataBytes = buildIkDhSignedDataV2(userId, ikDhPubB64),
                sigB64 = ikDhSigV2B64
            )
            if (!v2Ok) return false
            if (ikDhSigV1B64.isNotBlank()) {
                return EcdhHelper.verifySignature(
                    pubB64 = ikSignPubB64,
                    dataBytes = buildIkDhSignedData(ikDhPubB64),
                    sigB64 = ikDhSigV1B64
                )
            }
            return true
        }
        return EcdhHelper.verifySignature(
            pubB64 = ikSignPubB64,
            dataBytes = buildIkDhSignedData(ikDhPubB64),
            sigB64 = ikDhSigV1B64
        )
    }

    fun buildSpkSignedData(userId: Int, spkId: Int, spkPubB64: String, createdAt: Long): ByteArray {
        return "CC-SPK-v1|$userId|$spkId|$spkPubB64|$createdAt".toByteArray(Charsets.UTF_8)
    }

    /**
     * Verifica l'integrità crittografica della Identity Key locale e la ripara se corrotta:
     * - Se le coppie IK_sign/IK_dh sono valide ma `ik_dh_sig` è corrotta, rifirma in place (stesso Safety Number).
     * - Se le chiavi stesse sono corrotte/incoerenti, rigenera una nuova identità valida.
     *
     * @return Pair(identity, wasRepairedOrRegenerated)
     */
    fun verifyAndRepairLocalIdentity(context: Context? = null, userId: Int): Pair<LocalIdentityKeys, Boolean> {
        require(userId > 0) { "userId non valido: $userId" }
        synchronized(lock) {
            ensureAndroidStores(context)
            keyStorage.putInt(KEY_ACTIVE_USER_ID, userId)

            val rawJson = keyStorage.getString(identityKeyPref(userId))
            val existing = rawJson?.let {
                try { gson.fromJson(it, LocalIdentityKeys::class.java) } catch (_: Exception) { null }
            }

            if (existing != null && existing.userId == userId) {
                val token = identityToken(existing)
                if (validatedIdentityTokens[userId] == token) {
                    return Pair(existing, false)
                }

                val signOk = verifySignKeyPairMatch(existing.ikSignPrivB64, existing.ikSignPubB64)
                val dhOk = signOk && verifyDhKeyPairMatch(existing.ikDhPrivB64, existing.ikDhPubB64)
                if (signOk && dhOk) {
                    val sigOk = EcdhHelper.verifySignature(
                        existing.ikSignPubB64,
                        buildIkDhSignedData(existing.ikDhPubB64),
                        existing.ikDhSigB64
                    )
                    val sigV2Ok = !existing.ikDhSigV2B64.isNullOrBlank() && EcdhHelper.verifySignature(
                        existing.ikSignPubB64,
                        buildIkDhSignedDataV2(userId, existing.ikDhPubB64),
                        existing.ikDhSigV2B64
                    )
                    if (sigOk && sigV2Ok) {
                        validatedIdentityTokens[userId] = token
                        return Pair(existing, false)
                    }
                    // Solo firma v1/v2 mancante o corrotta: rifirma in-place preservando il Safety Number
                    val newV1 = if (sigOk) existing.ikDhSigB64 else EcdhHelper.signData(existing.ikSignPrivB64, buildIkDhSignedData(existing.ikDhPubB64))
                    val newV2 = if (sigV2Ok) existing.ikDhSigV2B64 else EcdhHelper.signData(existing.ikSignPrivB64, buildIkDhSignedDataV2(userId, existing.ikDhPubB64))
                    if (newV1 != null) {
                        val repaired = existing.copy(ikDhSigB64 = newV1, ikDhSigV2B64 = newV2)
                        keyStorage.putString(identityKeyPref(userId), gson.toJson(repaired))
                        validatedIdentityTokens[userId] = identityToken(repaired)
                        return Pair(repaired, !sigOk)
                    }
                }
                // Evita di distruggere un'identità strutturalmente valida su un errore transitorio del provider JCA
                if (isValidEcPrivateKey(existing.ikSignPrivB64) &&
                    isValidEcPublicKey(existing.ikSignPubB64) &&
                    isValidEcPrivateKey(existing.ikDhPrivB64) &&
                    isValidEcPublicKey(existing.ikDhPubB64) &&
                    !signOk && EcdhHelper.signData(existing.ikSignPrivB64, SELF_TEST_PROBE) == null
                ) {
                    logError("Provider JCA non disponibile durante verifica IK per userId=$userId; identità preservata.")
                    return Pair(existing, false)
                }
                logError("Identity Key locale corrotta o incoerente per userId=$userId: rigenerazione automatica.")
                // Se l'identità cambia completamente, rimuovi anche la SPK firmata con la vecchia chiave
                keyStorage.remove(spkCurrentPref(userId))
                keyStorage.remove(spkPreviousPref(userId))
                validatedIdentityTokens.remove(userId)
                validatedSpkTokens.remove(userId)
            }

            val created = createFreshLocalIdentity(userId)
            return Pair(created, rawJson != null)
        }
    }

    fun ensureLocalIdentity(context: Context? = null, userId: Int): LocalIdentityKeys {
        return verifyAndRepairLocalIdentity(context, userId).first
    }

    fun getLocalIdentity(context: Context? = null, userId: Int? = null): LocalIdentityKeys? {
        synchronized(lock) {
            ensureAndroidStores(context)
            val uid = resolveUserId(userId)
            if (uid <= 0) return null
            val json = keyStorage.getString(identityKeyPref(uid)) ?: return null
            return try {
                gson.fromJson(json, LocalIdentityKeys::class.java)
            } catch (_: Exception) {
                null
            }
        }
    }

    fun ensureSignedPreKey(
        context: Context? = null,
        userId: Int,
        nowMillis: Long = System.currentTimeMillis(),
        forceRotate: Boolean = false
    ): Pair<SignedPreKeyRecord, Boolean> {
        require(userId > 0) { "userId non valido: $userId" }
        synchronized(lock) {
            val identity = ensureLocalIdentity(context, userId)
            val currentJson = keyStorage.getString(spkCurrentPref(userId))
            val current = currentJson?.let {
                try { gson.fromJson(it, SignedPreKeyRecord::class.java) } catch (_: Exception) { null }
            }

            val needsProdIdUpgrade = !isTestBackend && current != null && current.spkId < MIN_VALID_PROD_SPK_ID
            val currentSpkHealthy = if (current != null) {
                val tok = spkToken(userId, current, identity.ikSignPubB64)
                if (validatedSpkTokens[userId] == tok) {
                    true
                } else {
                    val ok = verifyDhKeyPairMatch(current.privB64, current.pubB64) &&
                        EcdhHelper.verifySignature(
                            identity.ikSignPubB64,
                            buildSpkSignedData(userId, current.spkId, current.pubB64, current.createdAt),
                            current.sigB64
                        )
                    if (ok) {
                        validatedSpkTokens[userId] = tok
                    } else {
                        logError("SignedPreKey ${current.spkId} corrotta o firma non valida per userId=$userId: rotazione automatica.")
                    }
                    ok
                }
            } else {
                false
            }

            if (!forceRotate && !needsProdIdUpgrade && current != null && currentSpkHealthy && (nowMillis - current.createdAt) < SPK_ROTATION_INTERVAL_MS) {
                saveToSpkHistory(userId, current)
                return Pair(current, false)
            }

            if (current != null && currentSpkHealthy) {
                keyStorage.putString(spkPreviousPref(userId), gson.toJson(current))
                saveToSpkHistory(userId, current)
            }

            val minSpkId = if (isTestBackend) 1 else defaultInitialSpkId()
            val nextId = maxOf(minSpkId, keyStorage.getInt(spkNextIdPref(userId), minSpkId))
            keyStorage.putInt(spkNextIdPref(userId), nextId + 1)

            val spkPair = EcdhHelper.generateKeyPair()
                ?: throw IllegalStateException("Impossibile generare coppia SignedPreKey")
            val spkSig = EcdhHelper.signData(
                identity.ikSignPrivB64,
                buildSpkSignedData(userId, nextId, spkPair.second, nowMillis)
            ) ?: throw IllegalStateException("Impossibile firmare SignedPreKey")

            val fresh = SignedPreKeyRecord(
                spkId = nextId,
                privB64 = spkPair.first,
                pubB64 = spkPair.second,
                sigB64 = spkSig,
                createdAt = nowMillis
            )
            keyStorage.putString(spkCurrentPref(userId), gson.toJson(fresh))
            validatedSpkTokens[userId] = spkToken(userId, fresh, identity.ikSignPubB64)
            saveToSpkHistory(userId, fresh)
            return Pair(fresh, true)
        }
    }

    fun getSignedPreKey(spkId: Int, userId: Int? = null, context: Context? = null): SignedPreKeyRecord? {
        synchronized(lock) {
            ensureAndroidStores(context)
            val uid = resolveUserId(userId)
            if (uid <= 0) return null

            val current = keyStorage.getString(spkCurrentPref(uid))?.let {
                try { gson.fromJson(it, SignedPreKeyRecord::class.java) } catch (_: Exception) { null }
            }
            if (current != null && current.spkId == spkId) return current

            val previous = keyStorage.getString(spkPreviousPref(uid))?.let {
                try { gson.fromJson(it, SignedPreKeyRecord::class.java) } catch (_: Exception) { null }
            }
            if (previous != null && previous.spkId == spkId) return previous

            val history = loadSpkHistory(uid)
            return history.records[spkId]
        }
    }

    fun getCurrentSignedPreKey(userId: Int? = null, context: Context? = null): SignedPreKeyRecord? {
        synchronized(lock) {
            ensureAndroidStores(context)
            val uid = resolveUserId(userId)
            if (uid <= 0) return null
            return keyStorage.getString(spkCurrentPref(uid))?.let {
                try { gson.fromJson(it, SignedPreKeyRecord::class.java) } catch (_: Exception) { null }
            }
        }
    }

    fun getPreviousSignedPreKey(userId: Int? = null, context: Context? = null): SignedPreKeyRecord? {
        synchronized(lock) {
            ensureAndroidStores(context)
            val uid = resolveUserId(userId)
            if (uid <= 0) return null
            return keyStorage.getString(spkPreviousPref(uid))?.let {
                try { gson.fromJson(it, SignedPreKeyRecord::class.java) } catch (_: Exception) { null }
            }
        }
    }

    private fun defaultInitialOpkId(): Int =
        MIN_VALID_OPK_ID + (((System.currentTimeMillis() / 1000L) % 5_000_000L).toInt().coerceAtLeast(1) * 100) + 1

    private fun loadOpkStore(userId: Int): OpkStoreWrapper {
        val json = keyStorage.getString(opkStorePref(userId)) ?: return OpkStoreWrapper(nextOpkId = defaultInitialOpkId())
        val loaded = try {
            gson.fromJson(json, OpkStoreWrapper::class.java) ?: OpkStoreWrapper(nextOpkId = defaultInitialOpkId())
        } catch (_: Exception) {
            OpkStoreWrapper(nextOpkId = defaultInitialOpkId())
        }
        if (loaded.nextOpkId < MIN_VALID_OPK_ID || loaded.nextOpkId > Int.MAX_VALUE - 10_000) {
            if (loaded.keys.isNotEmpty() && loaded.nextOpkId < MIN_VALID_OPK_ID && loaded.nextOpkId >= 0) {
                archiveOpks(userId, loaded.keys.values)
                loaded.keys.clear()
            }
            var candidate = defaultInitialOpkId()
            val maxExisting = loaded.keys.keys.maxOrNull() ?: 0
            if (maxExisting in MIN_VALID_OPK_ID..(Int.MAX_VALUE - 10_000)) {
                candidate = maxOf(candidate, maxExisting + 1)
            }
            loaded.nextOpkId = candidate
            saveOpkStore(userId, loaded)
        }
        return loaded
    }

    private fun saveOpkStore(userId: Int, wrapper: OpkStoreWrapper) {
        keyStorage.putString(opkStorePref(userId), gson.toJson(wrapper))
    }

    private fun loadPendingOpkBatch(userId: Int): MutableList<OneTimePreKeyRecord> {
        val json = keyStorage.getString(opkPendingPref(userId)) ?: return mutableListOf()
        return try {
            (gson.fromJson(json, PendingOpkBatchWrapper::class.java)?.keys ?: emptyList())
                .filter { isValidEcPrivateKey(it.privB64) && isValidEcPublicKey(it.pubB64) }
                .take(DEFAULT_OPK_BATCH_SIZE)
                .toMutableList()
        } catch (_: Exception) {
            mutableListOf()
        }
    }

    private fun savePendingOpkBatch(userId: Int, batch: List<OneTimePreKeyRecord>) {
        if (batch.isEmpty()) {
            keyStorage.remove(opkPendingPref(userId))
        } else {
            keyStorage.putString(
                opkPendingPref(userId),
                gson.toJson(PendingOpkBatchWrapper(batch.take(DEFAULT_OPK_BATCH_SIZE).toMutableList()))
            )
        }
    }

    fun generateOneTimePreKeys(
        userId: Int,
        count: Int = DEFAULT_OPK_BATCH_SIZE,
        context: Context? = null
    ): List<OneTimePreKeyRecord> {
        require(userId > 0) { "userId non valido: $userId" }
        if (count <= 0) return emptyList()
        synchronized(lock) {
            ensureAndroidStores(context)
            keyStorage.putInt(KEY_ACTIVE_USER_ID, userId)

            val store = loadOpkStore(userId)
            val generated = ArrayList<OneTimePreKeyRecord>(count)
            for (i in 0 until count) {
                if (store.nextOpkId >= Int.MAX_VALUE - 100 || store.nextOpkId < MIN_VALID_OPK_ID) {
                    store.nextOpkId = defaultInitialOpkId()
                }
                while (store.keys.containsKey(store.nextOpkId)) {
                    store.nextOpkId = if (store.nextOpkId >= Int.MAX_VALUE - 10) defaultInitialOpkId() else store.nextOpkId + 1
                }
                val opkId = store.nextOpkId++
                val pair = EcdhHelper.generateKeyPair()
                    ?: throw IllegalStateException("Impossibile generare OPK #$opkId")
                val rec = OneTimePreKeyRecord(opkId = opkId, privB64 = pair.first, pubB64 = pair.second)
                store.keys[opkId] = rec
                generated.add(rec)
            }
            saveOpkStore(userId, store)
            return generated
        }
    }

    /**
     * Restituisce un batch pendente (max DEFAULT_OPK_BATCH_SIZE) da caricare tramite `upload_prekeys`.
     * Se il precedente upload non è andato a buon fine, riusa lo STESSO batch invece di accumulare OPK all'infinito.
     */
    fun getOrCreatePendingOpkBatch(
        userId: Int,
        serverCount: Int,
        targetCount: Int = DEFAULT_OPK_BATCH_SIZE,
        minThreshold: Int = LOW_OPK_THRESHOLD,
        context: Context? = null
    ): List<OneTimePreKeyRecord> {
        require(userId > 0) { "userId non valido: $userId" }
        synchronized(lock) {
            ensureAndroidStores(context)
            val pending = loadPendingOpkBatch(userId)
            if (pending.isNotEmpty()) {
                return pending
            }
            val store = loadOpkStore(userId)
            val localCount = store.keys.size
            val effectiveCount = minOf(localCount, serverCount.coerceAtLeast(0))
            if (localCount > 0 && effectiveCount >= minThreshold) {
                return emptyList()
            }
            val missing = (targetCount - effectiveCount).coerceIn(1, DEFAULT_OPK_BATCH_SIZE)
            val created = generateOneTimePreKeys(userId, missing, context)
            savePendingOpkBatch(userId, created)
            return created
        }
    }

    fun markPendingOpkBatchUploaded(
        userId: Int,
        uploadedOpkIds: Collection<Int>,
        context: Context? = null
    ) {
        if (userId <= 0 || uploadedOpkIds.isEmpty()) return
        synchronized(lock) {
            ensureAndroidStores(context)
            val idSet = uploadedOpkIds.toSet()
            val remaining = loadPendingOpkBatch(userId).filterNot { idSet.contains(it.opkId) }
            savePendingOpkBatch(userId, remaining)
        }
    }

    fun replenishOneTimePreKeysIfNeeded(
        userId: Int,
        serverCount: Int? = null,
        targetCount: Int = DEFAULT_OPK_BATCH_SIZE,
        minThreshold: Int = LOW_OPK_THRESHOLD,
        context: Context? = null
    ): List<OneTimePreKeyRecord> {
        require(userId > 0) { "userId non valido: $userId" }
        synchronized(lock) {
            ensureAndroidStores(context)
            val store = loadOpkStore(userId)
            val localCount = store.keys.size
            val effectiveCount = serverCount?.let { minOf(localCount, it) } ?: localCount
            if (localCount > 0 && effectiveCount >= minThreshold) {
                return emptyList()
            }
            val missing = maxOf(1, targetCount - effectiveCount)
            return generateOneTimePreKeys(userId, missing, context)
        }
    }

    fun peekOneTimePreKey(
        opkId: Int,
        userId: Int? = null,
        context: Context? = null
    ): OneTimePreKeyRecord? {
        synchronized(lock) {
            ensureAndroidStores(context)
            val uid = resolveUserId(userId)
            if (uid <= 0) return null
            val store = loadOpkStore(uid)
            store.keys[opkId]?.let { return it }
            val archive = loadOpkArchive(uid)
            return archive.keys[opkId]
        }
    }

    fun consumeOneTimePreKey(
        opkId: Int,
        userId: Int? = null,
        context: Context? = null
    ): OneTimePreKeyRecord? {
        synchronized(lock) {
            ensureAndroidStores(context)
            val uid = resolveUserId(userId)
            if (uid <= 0) return null
            val store = loadOpkStore(uid)
            val removed = store.keys.remove(opkId)
            if (removed != null) {
                saveOpkStore(uid, store)
                return removed
            }
            val archive = loadOpkArchive(uid)
            val archivedRemoved = archive.keys.remove(opkId) ?: return null
            keyStorage.putString(opkArchivePref(uid), gson.toJson(archive))
            return archivedRemoved
        }
    }

    fun getLocalOneTimePreKeyCount(userId: Int? = null, context: Context? = null): Int {
        synchronized(lock) {
            ensureAndroidStores(context)
            val uid = resolveUserId(userId)
            if (uid <= 0) return 0
            return loadOpkStore(uid).keys.size
        }
    }

    fun getAllLocalOneTimePreKeys(userId: Int? = null, context: Context? = null): List<OneTimePreKeyRecord> {
        synchronized(lock) {
            ensureAndroidStores(context)
            val uid = resolveUserId(userId)
            if (uid <= 0) return emptyList()
            return loadOpkStore(uid).keys.values.sortedBy { it.opkId }
        }
    }

    fun toOpksUploadJson(opks: List<OneTimePreKeyRecord>): String {
        val dtos = opks.map { OneTimePreKeyUploadDto(opkId = it.opkId, opkPub = it.pubB64) }
        return gson.toJson(dtos)
    }

    fun verifyAndRepairLocalBundle(
        context: Context? = null,
        userId: Int,
        nowMillis: Long = System.currentTimeMillis(),
        forceRotate: Boolean = false
    ): Pair<LocalKeyBundleUpload, Boolean> {
        synchronized(lock) {
            val (identity, idRepaired) = verifyAndRepairLocalIdentity(context, userId)
            val (spk, spkRotated) = ensureSignedPreKey(context, userId, nowMillis, forceRotate = forceRotate)
            val opkStore = loadOpkStore(userId)

            // Rimuove eventuali OPK corrotte dal pool locale
            val invalidOpkIds = opkStore.keys.entries
                .filter { (_, rec) -> !isValidEcPrivateKey(rec.privB64) || !isValidEcPublicKey(rec.pubB64) }
                .map { it.key }
            var opksRepaired = false
            if (invalidOpkIds.isNotEmpty()) {
                invalidOpkIds.forEach { opkStore.keys.remove(it) }
                saveOpkStore(userId, opkStore)
                opksRepaired = true
            }

            val opks = if (opkStore.keys.isEmpty()) {
                opksRepaired = true
                generateOneTimePreKeys(userId, DEFAULT_OPK_BATCH_SIZE, context)
            } else if ((forceRotate || opksRepaired) && opkStore.keys.size < DEFAULT_OPK_BATCH_SIZE) {
                replenishOneTimePreKeysIfNeeded(
                    userId = userId,
                    serverCount = opkStore.keys.size,
                    targetCount = DEFAULT_OPK_BATCH_SIZE,
                    minThreshold = DEFAULT_OPK_BATCH_SIZE,
                    context = context
                )
                getAllLocalOneTimePreKeys(userId, context)
            } else {
                opkStore.keys.values.sortedBy { it.opkId }
            }
            val uploadOpks = opks.takeLast(DEFAULT_OPK_BATCH_SIZE)
            val upload = LocalKeyBundleUpload(
                userId = userId,
                ikSignPubB64 = identity.ikSignPubB64,
                ikDhPubB64 = identity.ikDhPubB64,
                ikDhSigB64 = identity.ikDhSigB64,
                ikDhSigV2B64 = identity.ikDhSigV2B64,
                spkId = spk.spkId,
                spkPubB64 = spk.pubB64,
                spkSigB64 = spk.sigB64,
                spkCreatedAt = spk.createdAt,
                oneTimePreKeys = uploadOpks,
                opksJson = toOpksUploadJson(uploadOpks)
            )
            return Pair(upload, idRepaired || spkRotated || opksRepaired)
        }
    }

    fun ensureLocalBundle(
        context: Context? = null,
        userId: Int,
        nowMillis: Long = System.currentTimeMillis(),
        forceRotate: Boolean = false
    ): LocalKeyBundleUpload {
        return verifyAndRepairLocalBundle(context, userId, nowMillis, forceRotate).first
    }

    fun verifyRemoteBundle(bundle: RemotePreKeyBundle): Boolean {
        return verifyRemoteBundle(
            userId = bundle.userId,
            ikSignPubB64 = bundle.ikSignPubB64,
            ikDhPubB64 = bundle.ikDhPubB64,
            ikDhSigB64 = bundle.ikDhSigB64,
            spkId = bundle.spkId,
            spkPubB64 = bundle.spkPubB64,
            spkSigB64 = bundle.spkSigB64,
            spkCreatedAt = bundle.spkCreatedAt,
            opkPubB64 = bundle.opkPubB64,
            ikDhSigV2B64 = bundle.ikDhSigV2B64
        )
    }

    fun verifyRemoteBundle(
        userId: Int,
        ikSignPubB64: String,
        ikDhPubB64: String,
        ikDhSigB64: String,
        spkId: Int,
        spkPubB64: String,
        spkSigB64: String,
        spkCreatedAt: Long,
        opkPubB64: String? = null,
        ikDhSigV2B64: String? = null
    ): Boolean {
        if (userId <= 0 || spkId <= 0 || spkCreatedAt < 0L) return false
        if (!isValidEcPublicKey(ikSignPubB64)) return false
        if (!isValidEcPublicKey(ikDhPubB64)) return false
        if (!isValidEcPublicKey(spkPubB64)) return false
        if (!opkPubB64.isNullOrBlank() && !isValidEcPublicKey(opkPubB64)) return false

        val ikDhOk = verifyIkDhSignature(
            userId = userId,
            ikSignPubB64 = ikSignPubB64,
            ikDhPubB64 = ikDhPubB64,
            ikDhSigV1B64 = ikDhSigB64,
            ikDhSigV2B64 = ikDhSigV2B64
        )
        if (!ikDhOk) return false

        val spkOk = EcdhHelper.verifySignature(
            pubB64 = ikSignPubB64,
            dataBytes = buildSpkSignedData(userId, spkId, spkPubB64, spkCreatedAt),
            sigB64 = spkSigB64
        )
        return spkOk
    }

    // ==================== TOFU FAIL-CLOSED ====================

    fun evaluateOrPinIdentity(
        peerUserId: Int,
        ikSignPubB64: String,
        ikDhPubB64: String
    ): TofuEvaluation = evaluateOrPinIdentity(null, peerUserId, ikSignPubB64, ikDhPubB64, 1)

    fun evaluateOrPinIdentity(
        context: Context?,
        peerUserId: Int,
        ikSignPubB64: String,
        ikDhPubB64: String,
        deviceNum: Int = 1,
        authByDeviceNum: Int? = null,
        authCertSig: String? = null,
        authCertTs: Long? = null,
        platform: String? = null,
        isPrimary: Boolean = (deviceNum <= 1)
    ): TofuEvaluation {
        synchronized(lock) {
            ensureAndroidStores(context)
            val effectiveDevNum = deviceNum.coerceAtLeast(1)
            val now = System.currentTimeMillis()
            val fpHex = EcdhHelper.computeIdentityFingerprint(peerUserId, ikSignPubB64, ikDhPubB64)
            val existing = identityStore.getByPeerAndDevice(peerUserId, effectiveDevNum)

            // Verify CC-DEV-CERT-v1 strictly against primary device (device_num=1 / isPrimary)
            val certIssuer = authByDeviceNum ?: 1
            val primaryPinned = if (effectiveDevNum > 1 && certIssuer == 1 && !authCertSig.isNullOrBlank() && authCertTs != null) {
                identityStore.getByPeerAndDevice(peerUserId, 1)?.takeIf { it.isPrimary }
            } else null
            val hasValidPrimaryCert = primaryPinned != null &&
                primaryPinned.trustState != TrustedIdentityEntity.STATE_KEY_CHANGED &&
                verifyDeviceCert(
                    userId = peerUserId,
                    deviceNum = effectiveDevNum,
                    devIkSignPubB64 = ikSignPubB64,
                    devIkDhPubB64 = ikDhPubB64,
                    certTs = authCertTs,
                    certSigB64 = authCertSig,
                    primaryIkSignPubB64 = primaryPinned.ikSignPubB64
                )
            val certifiedTrustState = if (hasValidPrimaryCert && primaryPinned != null) {
                if (primaryPinned.trustState == TrustedIdentityEntity.STATE_VERIFIED) {
                    TrustedIdentityEntity.STATE_VERIFIED
                } else {
                    TrustedIdentityEntity.STATE_UNVERIFIED
                }
            } else null

            if (existing == null) {
                val initialState = certifiedTrustState ?: TrustedIdentityEntity.STATE_UNVERIFIED
                val fresh = TrustedIdentityEntity(
                    peerUserId = peerUserId,
                    deviceNum = effectiveDevNum,
                    ikSignPubB64 = ikSignPubB64,
                    ikDhPubB64 = ikDhPubB64,
                    fingerprintHex = fpHex,
                    trustState = initialState,
                    firstSeenAt = now,
                    verifiedAt = if (initialState == TrustedIdentityEntity.STATE_VERIFIED) now else null,
                    authByDeviceNum = if (hasValidPrimaryCert) certIssuer else authByDeviceNum,
                    authCertSig = if (hasValidPrimaryCert) authCertSig else null,
                    authCertTs = if (hasValidPrimaryCert) authCertTs else null,
                    platform = platform,
                    isPrimary = isPrimary
                )
                identityStore.upsert(fresh)
                return TofuEvaluation(
                    peerUserId = peerUserId,
                    trustState = fresh.trustState,
                    allowed = true,
                    isFirstContact = true,
                    keyChanged = false,
                    fingerprintHex = fpHex,
                    entity = fresh
                )
            }

            val keysMatch = existing.ikSignPubB64 == ikSignPubB64 && existing.ikDhPubB64 == ikDhPubB64
            if (keysMatch) {
                val upgraded = if (hasValidPrimaryCert &&
                    (existing.authCertSig != authCertSig ||
                        (certifiedTrustState == TrustedIdentityEntity.STATE_VERIFIED && existing.trustState == TrustedIdentityEntity.STATE_UNVERIFIED))
                ) {
                    existing.copy(
                        trustState = if (existing.trustState == TrustedIdentityEntity.STATE_KEY_CHANGED) existing.trustState else (certifiedTrustState ?: existing.trustState),
                        verifiedAt = if (certifiedTrustState == TrustedIdentityEntity.STATE_VERIFIED) (existing.verifiedAt ?: now) else existing.verifiedAt,
                        authByDeviceNum = certIssuer,
                        authCertSig = authCertSig,
                        authCertTs = authCertTs,
                        platform = platform ?: existing.platform,
                        isPrimary = isPrimary
                    ).also { identityStore.upsert(it) }
                } else {
                    existing
                }
                val allowed = upgraded.trustState != TrustedIdentityEntity.STATE_KEY_CHANGED
                return TofuEvaluation(
                    peerUserId = peerUserId,
                    trustState = upgraded.trustState,
                    allowed = allowed,
                    isFirstContact = false,
                    keyChanged = !allowed,
                    fingerprintHex = upgraded.fingerprintHex,
                    entity = upgraded
                )
            }

            // Valid CC-DEV-CERT-v1 from the already-pinned primary authorises a newly linked/rotated secondary device
            if (hasValidPrimaryCert && certifiedTrustState != null) {
                val updated = existing.copy(
                    ikSignPubB64 = ikSignPubB64,
                    ikDhPubB64 = ikDhPubB64,
                    fingerprintHex = fpHex,
                    trustState = certifiedTrustState,
                    verifiedAt = if (certifiedTrustState == TrustedIdentityEntity.STATE_VERIFIED) now else null,
                    authByDeviceNum = certIssuer,
                    authCertSig = authCertSig,
                    authCertTs = authCertTs,
                    platform = platform ?: existing.platform,
                    isPrimary = isPrimary
                )
                identityStore.upsert(updated)
                return TofuEvaluation(
                    peerUserId = peerUserId,
                    trustState = updated.trustState,
                    allowed = true,
                    isFirstContact = false,
                    keyChanged = false,
                    fingerprintHex = fpHex,
                    entity = updated
                )
            }

            // Chiave cambiata senza certificato valido: Fail-Closed per questo specifico dispositivo
            if (existing.trustState != TrustedIdentityEntity.STATE_KEY_CHANGED) {
                keyStorage.putString(
                    peerPrevKeyPref(peerUserId, effectiveDevNum),
                    gson.toJson(PreviousPeerKeyRecord(existing.ikSignPubB64, existing.ikDhPubB64))
                )
            } else {
                recordRejectedPeerIdentityLocked(peerUserId, existing.ikSignPubB64, existing.ikDhPubB64, effectiveDevNum)
            }
            val changed = existing.copy(
                ikSignPubB64 = ikSignPubB64,
                ikDhPubB64 = ikDhPubB64,
                fingerprintHex = fpHex,
                trustState = TrustedIdentityEntity.STATE_KEY_CHANGED,
                verifiedAt = null,
                authByDeviceNum = null,
                authCertSig = null,
                authCertTs = null,
                platform = platform ?: existing.platform,
                isPrimary = isPrimary
            )
            identityStore.upsert(changed)
            return TofuEvaluation(
                peerUserId = peerUserId,
                trustState = TrustedIdentityEntity.STATE_KEY_CHANGED,
                allowed = false,
                isFirstContact = false,
                keyChanged = true,
                fingerprintHex = fpHex,
                entity = changed
            )
        }
    }

    private fun loadRejectedKeyHashesLocked(peerUserId: Int, deviceNum: Int = 1): MutableList<String> {
        val json = keyStorage.getString(peerRejectedKeysPref(peerUserId, deviceNum)) ?: return mutableListOf()
        return try {
            gson.fromJson(json, RejectedKeyListWrapper::class.java)?.hashes?.toMutableList() ?: mutableListOf()
        } catch (_: Exception) {
            mutableListOf()
        }
    }

    private fun recordRejectedPeerIdentityLocked(peerUserId: Int, ikSignPubB64: String, ikDhPubB64: String, deviceNum: Int = 1) {
        if (ikSignPubB64.isBlank() || ikDhPubB64.isBlank()) return
        val hash = peerIdentityHash(ikSignPubB64, ikDhPubB64)
        val hashes = loadRejectedKeyHashesLocked(peerUserId, deviceNum)
        hashes.remove(hash)
        hashes.add(hash)
        while (hashes.size > MAX_REJECTED_PEER_KEYS) {
            hashes.removeAt(0)
        }
        keyStorage.putString(peerRejectedKeysPref(peerUserId, deviceNum), gson.toJson(RejectedKeyListWrapper(hashes)))
    }

    private fun promotePreviousKeyToRejectedLocked(peerUserId: Int, acceptedSign: String, acceptedDh: String, deviceNum: Int = 1) {
        val prevJson = keyStorage.getString(peerPrevKeyPref(peerUserId, deviceNum)) ?: return
        val prev = try { gson.fromJson(prevJson, PreviousPeerKeyRecord::class.java) } catch (_: Exception) { null }
        if (prev != null && (prev.ikSignPubB64 != acceptedSign || prev.ikDhPubB64 != acceptedDh)) {
            recordRejectedPeerIdentityLocked(peerUserId, prev.ikSignPubB64, prev.ikDhPubB64, deviceNum)
        }
        keyStorage.remove(peerPrevKeyPref(peerUserId, deviceNum))
        val acceptedHash = peerIdentityHash(acceptedSign, acceptedDh)
        val hashes = loadRejectedKeyHashesLocked(peerUserId, deviceNum)
        if (hashes.remove(acceptedHash)) {
            keyStorage.putString(peerRejectedKeysPref(peerUserId, deviceNum), gson.toJson(RejectedKeyListWrapper(hashes)))
        }
    }

    fun isRejectedPeerIdentity(
        context: Context? = null,
        peerUserId: Int,
        ikSignPubB64: String,
        ikDhPubB64: String,
        deviceNum: Int = 1
    ): Boolean {
        if (peerUserId <= 0 || ikSignPubB64.isBlank() || ikDhPubB64.isBlank()) return false
        synchronized(lock) {
            ensureAndroidStores(context)
            val hash = peerIdentityHash(ikSignPubB64, ikDhPubB64)
            return loadRejectedKeyHashesLocked(peerUserId, deviceNum).contains(hash)
        }
    }

    fun confirmVerifiedIdentity(
        peerUserId: Int,
        ikSignPubB64: String? = null,
        ikDhPubB64: String? = null
    ): TrustedIdentityEntity? = confirmVerifiedIdentity(null, peerUserId, ikSignPubB64, ikDhPubB64, 1)

    fun confirmVerifiedIdentity(
        context: Context?,
        peerUserId: Int,
        ikSignPubB64: String? = null,
        ikDhPubB64: String? = null,
        deviceNum: Int = 1
    ): TrustedIdentityEntity? {
        synchronized(lock) {
            ensureAndroidStores(context)
            val effectiveDevNum = deviceNum.coerceAtLeast(1)
            val now = System.currentTimeMillis()
            val existing = identityStore.getByPeerAndDevice(peerUserId, effectiveDevNum)
            val signKey = ikSignPubB64?.takeIf { it.isNotBlank() } ?: existing?.ikSignPubB64 ?: return null
            val dhKey = ikDhPubB64?.takeIf { it.isNotBlank() } ?: existing?.ikDhPubB64 ?: return null
            if (existing != null && (existing.ikSignPubB64 != signKey || existing.ikDhPubB64 != dhKey)) {
                recordRejectedPeerIdentityLocked(peerUserId, existing.ikSignPubB64, existing.ikDhPubB64, effectiveDevNum)
            }
            promotePreviousKeyToRejectedLocked(peerUserId, signKey, dhKey, effectiveDevNum)
            val fpHex = EcdhHelper.computeIdentityFingerprint(peerUserId, signKey, dhKey)

            val updated = TrustedIdentityEntity(
                peerUserId = peerUserId,
                deviceNum = effectiveDevNum,
                ikSignPubB64 = signKey,
                ikDhPubB64 = dhKey,
                fingerprintHex = fpHex,
                trustState = TrustedIdentityEntity.STATE_VERIFIED,
                firstSeenAt = existing?.firstSeenAt ?: now,
                verifiedAt = now,
                authByDeviceNum = existing?.authByDeviceNum,
                authCertSig = existing?.authCertSig,
                authCertTs = existing?.authCertTs,
                platform = existing?.platform,
                isPrimary = existing?.isPrimary ?: (effectiveDevNum == 1)
            )
            identityStore.upsert(updated)
            keyStorage.putLong(peerResolvedAtPref(peerUserId, effectiveDevNum), now)
            return updated
        }
    }

    fun acceptKeyChange(
        peerUserId: Int,
        ikSignPubB64: String? = null,
        ikDhPubB64: String? = null
    ): TrustedIdentityEntity? = acceptKeyChange(null, peerUserId, ikSignPubB64, ikDhPubB64, 1)

    fun acceptKeyChange(
        context: Context?,
        peerUserId: Int,
        ikSignPubB64: String? = null,
        ikDhPubB64: String? = null,
        deviceNum: Int = 1
    ): TrustedIdentityEntity? {
        synchronized(lock) {
            ensureAndroidStores(context)
            val effectiveDevNum = deviceNum.coerceAtLeast(1)
            val now = System.currentTimeMillis()
            val existing = identityStore.getByPeerAndDevice(peerUserId, effectiveDevNum)
            val signKey = ikSignPubB64?.takeIf { it.isNotBlank() } ?: existing?.ikSignPubB64 ?: return null
            val dhKey = ikDhPubB64?.takeIf { it.isNotBlank() } ?: existing?.ikDhPubB64 ?: return null
            if (existing != null && (existing.ikSignPubB64 != signKey || existing.ikDhPubB64 != dhKey)) {
                recordRejectedPeerIdentityLocked(peerUserId, existing.ikSignPubB64, existing.ikDhPubB64, effectiveDevNum)
            }
            promotePreviousKeyToRejectedLocked(peerUserId, signKey, dhKey, effectiveDevNum)
            val fpHex = EcdhHelper.computeIdentityFingerprint(peerUserId, signKey, dhKey)

            val updated = TrustedIdentityEntity(
                peerUserId = peerUserId,
                deviceNum = effectiveDevNum,
                ikSignPubB64 = signKey,
                ikDhPubB64 = dhKey,
                fingerprintHex = fpHex,
                trustState = TrustedIdentityEntity.STATE_UNVERIFIED,
                firstSeenAt = existing?.firstSeenAt ?: now,
                verifiedAt = null,
                authByDeviceNum = existing?.authByDeviceNum,
                authCertSig = existing?.authCertSig,
                authCertTs = existing?.authCertTs,
                platform = existing?.platform,
                isPrimary = existing?.isPrimary ?: (effectiveDevNum == 1)
            )
            identityStore.upsert(updated)
            keyStorage.putLong(peerResolvedAtPref(peerUserId, effectiveDevNum), now)
            return updated
        }
    }

    fun getPeerIdentityResolvedAt(context: Context? = null, peerUserId: Int, deviceNum: Int = 1): Long {
        synchronized(lock) {
            ensureAndroidStores(context)
            val effectiveDevNum = deviceNum.coerceAtLeast(1)
            val stored = keyStorage.getLong(peerResolvedAtPref(peerUserId, effectiveDevNum), 0L)
            val verified = identityStore.getByPeerAndDevice(peerUserId, effectiveDevNum)?.verifiedAt ?: 0L
            return maxOf(stored, verified)
        }
    }

    fun isOlderThanPeerResolution(context: Context? = null, peerUserId: Int, messageTs: Long, deviceNum: Int = 1): Boolean {
        if (messageTs <= 0L) return false
        val resolvedAt = getPeerIdentityResolvedAt(context, peerUserId, deviceNum)
        return resolvedAt > 0L && messageTs < resolvedAt
    }

    fun getTrustedIdentity(context: Context? = null, peerUserId: Int, deviceNum: Int = 1): TrustedIdentityEntity? {
        synchronized(lock) {
            ensureAndroidStores(context)
            return if (deviceNum <= 1) {
                identityStore.getByPeerAndDevice(peerUserId, 1) ?: identityStore.getByPeerId(peerUserId)
            } else {
                identityStore.getByPeerAndDevice(peerUserId, deviceNum)
            }
        }
    }

    fun getAllTrustedIdentitiesForPeer(context: Context? = null, peerUserId: Int): List<TrustedIdentityEntity> {
        synchronized(lock) {
            ensureAndroidStores(context)
            return identityStore.getAllForPeer(peerUserId)
        }
    }

    fun isIdentityAllowedForSend(context: Context? = null, peerUserId: Int, deviceNum: Int = 1): Boolean {
        synchronized(lock) {
            ensureAndroidStores(context)
            val existing = if (deviceNum <= 1) {
                identityStore.getByPeerAndDevice(peerUserId, 1) ?: identityStore.getByPeerId(peerUserId)
            } else {
                identityStore.getByPeerAndDevice(peerUserId, deviceNum)
            } ?: return true
            return existing.trustState != TrustedIdentityEntity.STATE_KEY_CHANGED
        }
    }

    fun clearUserKeys(context: Context? = null, userId: Int, purgeArchives: Boolean = false) {
        synchronized(lock) {
            ensureAndroidStores(context)
            if (purgeArchives) {
                keyStorage.remove(spkHistoryPref(userId))
                keyStorage.remove(opkArchivePref(userId))
            } else {
                val currentSpk = getCurrentSignedPreKey(userId, context)
                val prevSpk = getPreviousSignedPreKey(userId, context)
                saveToSpkHistory(userId, currentSpk, prevSpk)

                val existingOpkStore = loadOpkStore(userId)
                if (existingOpkStore.keys.isNotEmpty()) {
                    archiveOpks(userId, existingOpkStore.keys.values)
                }
            }

            val existingNextSpkId = keyStorage.getInt(spkNextIdPref(userId), 1)
            val bumpedSpkId = if (isTestBackend) {
                existingNextSpkId + 1
            } else {
                maxOf(existingNextSpkId + 1, defaultInitialSpkId())
            }
            keyStorage.putInt(spkNextIdPref(userId), bumpedSpkId)

            keyStorage.remove(identityKeyPref(userId))
            keyStorage.remove(spkCurrentPref(userId))
            keyStorage.remove(spkPreviousPref(userId))
            keyStorage.remove(opkStorePref(userId))
            keyStorage.remove(opkPendingPref(userId))
            validatedIdentityTokens.remove(userId)
            validatedSpkTokens.remove(userId)
            if (keyStorage.getInt(KEY_ACTIVE_USER_ID, 0) == userId) {
                keyStorage.remove(KEY_ACTIVE_USER_ID)
            }
        }
    }

    fun clearAll(context: Context? = null) {
        synchronized(lock) {
            ensureAndroidStores(context)
            keyStorage.clearAll()
            identityStore.clearAll()
            validatedIdentityTokens.clear()
            validatedSpkTokens.clear()
        }
    }
}
