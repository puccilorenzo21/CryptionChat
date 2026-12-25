package com.lollo1344.cryptionchat

import android.content.Context
import android.util.Log
import com.google.gson.Gson
import com.google.gson.annotations.SerializedName
import java.security.MessageDigest

/**
 * Implementazione del protocollo X3DH (Extended Triple Diffie-Hellman) su curva secp256r1
 * per bootstrap asincrono Zero-Knowledge senza dipendenza da chiavi generate dal server.
 */
object X3dhHelper {

    private const val TAG = "X3dhHelper"
    private const val OPK_CACHE_TTL_MS = 60_000L
    private const val MAX_OPK_CACHE_ENTRIES = 32
    private val X3DH_INFO = "CryptionChat-X3DH-v1".toByteArray(Charsets.UTF_8)
    private val gson = Gson()
    private data class CachedOpk(val record: IdentityKeyManager.OneTimePreKeyRecord, val cachedAtMs: Long)
    private val sameHandshakeOpkCache = java.util.concurrent.ConcurrentHashMap<String, CachedOpk>()

    data class X3dhInitHeader(
        @SerializedName("ver") val ver: Int = 2,
        @SerializedName("ik_sign_a") val ikSignA: String,
        @SerializedName("ik_dh_a") val ikDhA: String,
        @SerializedName("ik_dh_sig_a") val ikDhSigA: String,
        @SerializedName("ik_dh_sig_v2_a") val ikDhSigV2A: String? = null,
        @SerializedName("ek_a") val ekA: String,
        @SerializedName("spk_id_b") val spkIdB: Int,
        @SerializedName("opk_id_b") val opkIdB: Int? = null,
        @SerializedName("ts") val ts: Long = System.currentTimeMillis(),
        @SerializedName("sdn") val sdn: Int? = null,
        @SerializedName("rdn") val rdn: Int? = null
    )

    fun clearRuntimeCaches() {
        sameHandshakeOpkCache.clear()
    }

    private fun pruneExpiredOpkCache(nowMs: Long = System.currentTimeMillis()) {
        sameHandshakeOpkCache.entries.removeIf { (nowMs - it.value.cachedAtMs) > OPK_CACHE_TTL_MS }
        if (sameHandshakeOpkCache.size > MAX_OPK_CACHE_ENTRIES) {
            val overflow = sameHandshakeOpkCache.entries.sortedBy { it.value.cachedAtMs }
                .take(sameHandshakeOpkCache.size - MAX_OPK_CACHE_ENTRIES)
            overflow.forEach { sameHandshakeOpkCache.remove(it.key) }
        }
    }

    fun init(context: Context) {
        val appCtx = context.applicationContext
        IdentityKeyManager.init(appCtx)
        DoubleRatchetHelper.init(appCtx)
    }

    internal fun setStorageForTests(
        keyStorage: IdentityKeyManager.KeyStorage = IdentityKeyManager.InMemoryKeyStorage(),
        identityStore: IdentityKeyManager.TrustedIdentityStore = IdentityKeyManager.InMemoryTrustedIdentityStore(),
        ratchetStorage: DoubleRatchetHelper.StorageBackend = DoubleRatchetHelper.InMemoryStorageBackend()
    ) {
        sameHandshakeOpkCache.clear()
        IdentityKeyManager.setStorageForTests(keyStorage, identityStore)
        DoubleRatchetHelper.setStorageForTests(ratchetStorage)
    }

    private fun logError(message: String, t: Throwable? = null) {
        try {
            if (t != null) Log.e(TAG, message, t) else Log.e(TAG, message)
        } catch (_: Throwable) {
        }
    }

    fun parseHeader(x3dhInitHeaderJson: String): X3dhInitHeader? {
        if (x3dhInitHeaderJson.isBlank()) return null
        return try {
            gson.fromJson(x3dhInitHeaderJson, X3dhInitHeader::class.java)
        } catch (_: Exception) {
            null
        }
    }

    fun computeAssociatedData(
        ikSignA: String,
        ikDhA: String,
        ikSignB: String,
        ikDhB: String
    ): ByteArray {
        val md = MessageDigest.getInstance("SHA-256")
        return md.digest("CC-X3DH-AD-v1|$ikSignA|$ikDhA|$ikSignB|$ikDhB".toByteArray(Charsets.UTF_8))
    }

    private fun deriveSharedSecret(vararg dhOutputs: ByteArray): ByteArray {
        val fPrefix = ByteArray(32) { 0xFF.toByte() }
        var totalLen = fPrefix.size
        for (dh in dhOutputs) {
            totalLen += dh.size
        }
        val ikm = ByteArray(totalLen)
        System.arraycopy(fPrefix, 0, ikm, 0, fPrefix.size)
        var offset = fPrefix.size
        for (dh in dhOutputs) {
            System.arraycopy(dh, 0, ikm, offset, dh.size)
            offset += dh.size
        }
        return try {
            EcdhHelper.hkdfSha256(
                ikm = ikm,
                salt = ByteArray(32),
                info = X3DH_INFO,
                outputLength = 32
            )
        } finally {
            ikm.fill(0)
        }
    }

    /**
     * Inizializza una sessione Double Ratchet lato iniziatore (Alice) a partire dal
     * PreKey Bundle remoto verificato di Bob.
     *
     * @return Pair(sessionKeyId, x3dhInitHeaderJson) oppure null se verifica firma/TOFU fallisce.
     */
    fun initiateSession(
        myUserId: Int,
        remoteBundle: IdentityKeyManager.RemotePreKeyBundle,
        sessionAliasKey: String = DoubleRatchetHelper.pairwiseSessionKey(remoteBundle.userId, remoteBundle.deviceNum),
        context: Context? = null,
        myDeviceNum: Int = IdentityKeyManager.getMyDeviceNum(context, myUserId)
    ): Pair<String, String>? {
        val peerDeviceNum = remoteBundle.deviceNum.coerceAtLeast(1)
        val effMyDeviceNum = myDeviceNum.coerceAtLeast(1)
        if (myUserId <= 0 || sessionAliasKey.isBlank()) return null
        if (remoteBundle.userId == myUserId && peerDeviceNum == effMyDeviceNum) return null

        if (!IdentityKeyManager.verifyRemoteBundle(remoteBundle)) {
            logError("Verifica firme PreKeyBundle remoto fallita per userId=${remoteBundle.userId} dev=$peerDeviceNum")
            return null
        }

        // Skip TOFU pin check for our own sibling device only after verifying its key or pinning under (myUserId, peerDeviceNum)
        val tofu = IdentityKeyManager.evaluateOrPinIdentity(
            context = context,
            peerUserId = remoteBundle.userId,
            ikSignPubB64 = remoteBundle.ikSignPubB64,
            ikDhPubB64 = remoteBundle.ikDhPubB64,
            deviceNum = peerDeviceNum,
            authByDeviceNum = remoteBundle.authByDeviceNum,
            authCertSig = remoteBundle.authCertSig,
            authCertTs = remoteBundle.authCertTs,
            platform = remoteBundle.platform,
            isPrimary = remoteBundle.isPrimary ?: (peerDeviceNum == 1)
        )
        if (!tofu.allowed) {
            logError("TOFU fail-closed: Identity Key cambiata per peer=${remoteBundle.userId} dev=$peerDeviceNum")
            return null
        }

        val myIdentity = IdentityKeyManager.ensureLocalIdentity(context, myUserId)
        val ekA = EcdhHelper.generateKeyPair() ?: return null
        val ratchetPairA = EcdhHelper.generateKeyPair() ?: return null

        val dh1 = EcdhHelper.computeRawSharedSecret(myIdentity.ikDhPrivB64, remoteBundle.spkPubB64)
        val dh2 = EcdhHelper.computeRawSharedSecret(ekA.first, remoteBundle.ikDhPubB64)
        val dh3 = EcdhHelper.computeRawSharedSecret(ekA.first, remoteBundle.spkPubB64)

        val useOpk = remoteBundle.opkId != null &&
            remoteBundle.opkId >= IdentityKeyManager.MIN_VALID_OPK_ID &&
            !remoteBundle.opkPubB64.isNullOrBlank()
        val dh4 = if (useOpk) {
            EcdhHelper.computeRawSharedSecret(ekA.first, remoteBundle.opkPubB64!!)
        } else {
            null
        }

        if (dh1 == null || dh2 == null || dh3 == null || (useOpk && dh4 == null)) {
            dh1?.fill(0)
            dh2?.fill(0)
            dh3?.fill(0)
            dh4?.fill(0)
            return null
        }

        val sk = try {
            if (dh4 != null) deriveSharedSecret(dh1, dh2, dh3, dh4) else deriveSharedSecret(dh1, dh2, dh3)
        } finally {
            dh1.fill(0)
            dh2.fill(0)
            dh3.fill(0)
            dh4?.fill(0)
        }

        val ad = computeAssociatedData(
            ikSignA = myIdentity.ikSignPubB64,
            ikDhA = myIdentity.ikDhPubB64,
            ikSignB = remoteBundle.ikSignPubB64,
            ikDhB = remoteBundle.ikDhPubB64
        )

        val nowTs = System.currentTimeMillis()
        val initHeader = X3dhInitHeader(
            ver = 2,
            ikSignA = myIdentity.ikSignPubB64,
            ikDhA = myIdentity.ikDhPubB64,
            ikDhSigA = myIdentity.ikDhSigB64,
            ikDhSigV2A = myIdentity.ikDhSigV2B64,
            ekA = ekA.second,
            spkIdB = remoteBundle.spkId,
            opkIdB = if (useOpk) remoteBundle.opkId else null,
            ts = nowTs,
            sdn = effMyDeviceNum,
            rdn = peerDeviceNum
        )
        val x3dhInitHeaderJson = gson.toJson(initHeader)

        return try {
            val ok = DoubleRatchetHelper.initSessionFromX3dh(
                sessionAliasKey = sessionAliasKey,
                rootKey = sk,
                adBytes = ad,
                myDhPriv = ratchetPairA.first,
                myDhPub = ratchetPairA.second,
                theirRatchetPub = remoteBundle.spkPubB64,
                isInitiator = true,
                x3dhInitHeaderJson = x3dhInitHeaderJson,
                initTimestamp = nowTs
            )
            if (ok) Pair(sessionAliasKey, x3dhInitHeaderJson) else null
        } finally {
            sk.fill(0)
            ad.fill(0)
        }
    }

    /**
     * Accetta una sessione X3DH lato responder (Bob) a partire dall'header [x3dhInitHeaderJson]
     * ricevuto nel primo pacchetto `DR1:`. Consuma ed elimina immediatamente la OPK privata se usata.
     *
     * @return sessionKeyId inizializzato oppure null se verifica firma/TOFU/chiavi fallisce.
     */
    fun acceptSession(
        myUserId: Int,
        peerUserId: Int,
        x3dhInitHeaderJson: String,
        sessionAliasKey: String = DoubleRatchetHelper.pairwiseSessionKey(peerUserId),
        context: Context? = null,
        allowIdentityUpdate: Boolean = true,
        consumeOpkImmediately: Boolean = true,
        myDeviceNum: Int = IdentityKeyManager.getMyDeviceNum(context, myUserId),
        peerDeviceNum: Int = 0
    ): String? {
        val header = parseHeader(x3dhInitHeaderJson) ?: return null
        val resolvedPeerDev = if (peerDeviceNum > 0) peerDeviceNum else (header.sdn ?: 1)
        return acceptSession(
            myUserId = myUserId,
            peerUserId = peerUserId,
            header = header,
            sessionAliasKey = sessionAliasKey,
            context = context,
            allowIdentityUpdate = allowIdentityUpdate,
            consumeOpkImmediately = consumeOpkImmediately,
            myDeviceNum = myDeviceNum,
            peerDeviceNum = resolvedPeerDev
        )
    }

    fun finalizeAcceptedOpk(
        myUserId: Int,
        peerUserId: Int,
        header: X3dhInitHeader,
        context: Context? = null,
        peerDeviceNum: Int = header.sdn ?: 1
    ) {
        val opkId = header.opkIdB ?: return
        val cacheKey = "$myUserId|$peerUserId|$peerDeviceNum|${header.ekA}|$opkId"
        val consumed = IdentityKeyManager.consumeOneTimePreKey(opkId, myUserId, context)
        if (consumed != null) {
            pruneExpiredOpkCache()
            sameHandshakeOpkCache[cacheKey] = CachedOpk(consumed, System.currentTimeMillis())
        }
    }

    fun acceptSession(
        myUserId: Int,
        peerUserId: Int,
        header: X3dhInitHeader,
        sessionAliasKey: String = DoubleRatchetHelper.pairwiseSessionKey(peerUserId, header.sdn ?: 1),
        context: Context? = null,
        allowIdentityUpdate: Boolean = true,
        consumeOpkImmediately: Boolean = true,
        myDeviceNum: Int = IdentityKeyManager.getMyDeviceNum(context, myUserId),
        peerDeviceNum: Int = header.sdn ?: 1
    ): String? {
        val effMyDeviceNum = myDeviceNum.coerceAtLeast(1)
        val effPeerDeviceNum = peerDeviceNum.coerceAtLeast(1)
        if (myUserId <= 0 || peerUserId <= 0 || sessionAliasKey.isBlank()) return null
        if (peerUserId == myUserId && effPeerDeviceNum == effMyDeviceNum) return null
        if (header.ver != 2 || header.spkIdB <= 0) return null
        if (header.ikSignA.isBlank() || header.ikDhA.isBlank() || header.ikDhSigA.isBlank() || header.ekA.isBlank()) {
            return null
        }
        if (!EcdhHelper.isValidP256PublicKey(header.ekA)) return null

        val sigOk = IdentityKeyManager.verifyIkDhSignature(
            userId = peerUserId,
            ikSignPubB64 = header.ikSignA,
            ikDhPubB64 = header.ikDhA,
            ikDhSigV1B64 = header.ikDhSigA,
            ikDhSigV2B64 = header.ikDhSigV2A
        )
        if (!sigOk) {
            logError("Firma ik_dh_sig_a non valida per peer=$peerUserId dev=$effPeerDeviceNum")
            return null
        }

        val existingTrust = IdentityKeyManager.getTrustedIdentity(context, peerUserId, effPeerDeviceNum)
        if (existingTrust != null) {
            val keysMatch = existingTrust.ikSignPubB64 == header.ikSignA &&
                existingTrust.ikDhPubB64 == header.ikDhA
            if (existingTrust.trustState == TrustedIdentityEntity.STATE_KEY_CHANGED) {
                logError("TOFU fail-closed: Identity Key in attesa di conferma per peer=$peerUserId dev=$effPeerDeviceNum")
                return null
            }
            val isRejectedOldKey = !keysMatch && IdentityKeyManager.isRejectedPeerIdentity(
                context = context,
                peerUserId = peerUserId,
                ikSignPubB64 = header.ikSignA,
                ikDhPubB64 = header.ikDhA,
                deviceNum = effPeerDeviceNum
            )
            if (!keysMatch && (!allowIdentityUpdate || isRejectedOldKey || IdentityKeyManager.isOlderThanPeerResolution(context, peerUserId, header.ts, effPeerDeviceNum))) {
                return null
            }
        }

        val tofu = IdentityKeyManager.evaluateOrPinIdentity(
            context = context,
            peerUserId = peerUserId,
            ikSignPubB64 = header.ikSignA,
            ikDhPubB64 = header.ikDhA,
            deviceNum = effPeerDeviceNum
        )
        if (!tofu.allowed) {
            logError("TOFU fail-closed: Identity Key cambiata per peer=$peerUserId dev=$effPeerDeviceNum")
            return null
        }

        val myIdentity = IdentityKeyManager.ensureLocalIdentity(context, myUserId)
        val spkB = IdentityKeyManager.getSignedPreKey(header.spkIdB, myUserId, context) ?: run {
            logError("SignedPreKey ${header.spkIdB} non trovata per userId=$myUserId")
            return null
        }

        val opkB = if (header.opkIdB != null) {
            val nowMs = System.currentTimeMillis()
            pruneExpiredOpkCache(nowMs)
            val cacheKey = "$myUserId|$peerUserId|$effPeerDeviceNum|${header.ekA}|${header.opkIdB}"
            val fetched = if (consumeOpkImmediately) {
                IdentityKeyManager.consumeOneTimePreKey(header.opkIdB, myUserId, context)
            } else {
                IdentityKeyManager.peekOneTimePreKey(header.opkIdB, myUserId, context)
            }
            if (fetched != null) {
                if (consumeOpkImmediately) {
                    sameHandshakeOpkCache[cacheKey] = CachedOpk(fetched, nowMs)
                }
                fetched
            } else {
                sameHandshakeOpkCache[cacheKey]?.record ?: run {
                    logError("OneTimePreKey ${header.opkIdB} non trovata o già consumata per userId=$myUserId")
                    return null
                }
            }
        } else {
            null
        }

        val dh1 = EcdhHelper.computeRawSharedSecret(spkB.privB64, header.ikDhA)
        val dh2 = EcdhHelper.computeRawSharedSecret(myIdentity.ikDhPrivB64, header.ekA)
        val dh3 = EcdhHelper.computeRawSharedSecret(spkB.privB64, header.ekA)
        val dh4 = opkB?.let { EcdhHelper.computeRawSharedSecret(it.privB64, header.ekA) }

        if (dh1 == null || dh2 == null || dh3 == null || (opkB != null && dh4 == null)) {
            dh1?.fill(0)
            dh2?.fill(0)
            dh3?.fill(0)
            dh4?.fill(0)
            return null
        }

        val sk = try {
            if (dh4 != null) deriveSharedSecret(dh1, dh2, dh3, dh4) else deriveSharedSecret(dh1, dh2, dh3)
        } finally {
            dh1.fill(0)
            dh2.fill(0)
            dh3.fill(0)
            dh4?.fill(0)
        }

        val ad = computeAssociatedData(
            ikSignA = header.ikSignA,
            ikDhA = header.ikDhA,
            ikSignB = myIdentity.ikSignPubB64,
            ikDhB = myIdentity.ikDhPubB64
        )

        val initTs = if (header.ts > 0L) header.ts else System.currentTimeMillis()
        return try {
            val ok = DoubleRatchetHelper.initSessionFromX3dh(
                sessionAliasKey = sessionAliasKey,
                rootKey = sk,
                adBytes = ad,
                myDhPriv = spkB.privB64,
                myDhPub = spkB.pubB64,
                theirRatchetPub = header.ekA,
                isInitiator = false,
                x3dhInitHeaderJson = null,
                initTimestamp = initTs
            )
            if (ok) sessionAliasKey else null
        } finally {
            sk.fill(0)
            ad.fill(0)
        }
    }
}
