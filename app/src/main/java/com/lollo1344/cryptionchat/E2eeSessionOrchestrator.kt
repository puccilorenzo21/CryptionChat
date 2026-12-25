package com.lollo1344.cryptionchat

import android.content.Context
import android.content.Intent
import android.util.Log
import androidx.localbroadcastmanager.content.LocalBroadcastManager
import com.google.gson.Gson
import com.google.gson.JsonObject
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Orchestratore delle sessioni E2EE v2 (X3DH + Double Ratchet + Sender Keys + TOFU fail-closed).
 *
 * - Nessuna chiamata HTTP bloccante viene mai eseguita dentro i lock di stato.
 * - Backoff esponenziale persistente su distribuzioni bloccate, recovery request e rekey.
 * - Ordinamento handshake basato su cursori monotonici del server (`distId` / `messageId`)
 *   anziché sul solo wall-clock del client.
 * - Single-flight per sync bundle/distribuzioni e ring-buffer di sessioni pairwise precedenti.
 */
object E2eeSessionOrchestrator {

    private const val TAG = "E2eeOrchestrator"
    const val ACTION_IDENTITY_KEY_CHANGED = "com.lollo1344.cryptionchat.IDENTITY_KEY_CHANGED"
    const val EXTRA_PEER_USER_ID = "extra_peer_user_id"

    private const val DIST_TYPE_SENDER_KEY = "sender_key"
    private const val DIST_TYPE_PAIRWISE_REKEY = "pairwise_rekey"
    private const val DIST_TYPE_SENDER_KEY_REQUEST = "sender_key_request"
    private const val DIST_TYPE_PAIRWISE_REKEY_REQUEST = "pairwise_rekey_request"
    private const val DIST_TYPE_IDENTITY_CHANGED = "identity_changed"
    private const val DIST_TYPE_HISTORY_SYNC = "history_sync"
    private const val DIST_TYPE_DEVICE_CERT_READY = "device_cert_ready"
    const val ACTION_DEVICES_CHANGED = "com.lollo1344.cryptionchat.DEVICES_CHANGED"
    const val ACTION_HISTORY_SYNCED = "com.lollo1344.cryptionchat.HISTORY_SYNCED"
    const val ACTION_SYNC_EVENT = "com.lollo1344.cryptionchat.SYNC_EVENT"
    const val EXTRA_SYNC_EVENT_TYPE = "extra_sync_event_type"
    const val EXTRA_SYNC_EVENT_GROUP_ID = "extra_sync_event_group_id"
    const val EXTRA_SYNC_EVENT_PAYLOAD = "extra_sync_event_payload"

    private const val RECOVERY_COOLDOWN_MS = 15_000L
    private const val RECOVERY_MAX_ATTEMPTS = 5
    private const val RECOVERY_MAX_AGE_MS = 24L * 60L * 60L * 1000L
    private const val REKEY_SEND_BASE_COOLDOWN_MS = 15_000L
    private const val REALIGN_COOLDOWN_MS = 15_000L
    private const val IDENTITY_ENDPOINT_RETRY_MS = 5L * 60L * 1000L
    private const val BUNDLE_SYNC_MIN_INTERVAL_MS = 60_000L
    private const val ALT_SESSION_SLOTS = 3
    private const val MAX_FAILED_X3DH_PER_PEER = 64
    private const val MAX_GROUP_DIST_PARALLELISM = 4

    private val gson = Gson()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    private data class BackoffState(
        val attempts: Int = 0,
        val nextAllowedAtMs: Long = 0L
    )

    private data class PairwiseRekeyControlPayload(
        val type: String = DIST_TYPE_PAIRWISE_REKEY,
        val uid: Int,
        val ts: Long = System.currentTimeMillis()
    )

    private val syncingBundles = ConcurrentHashMap.newKeySet<Int>()
    private val distSyncInFlight = AtomicBoolean(false)
    private val bundleSyncLock = Any()
    private val pairwiseLock = Any()
    private val groupDistLock = Any()

    // Per-peer bounded LRU/set di hash X3DH falliti
    private val failedX3dhByPeer = ConcurrentHashMap<Int, LinkedHashSet<String>>()
    // Backoff in-memory per singoli distribution ID temporaneamente non ACKabili (TOFU / rete)
    private val distItemBackoff = ConcurrentHashMap<Long, BackoffState>()
    // Backoff per recovery request e rekey (persistiti anche su SecurePrefs)
    private val recoveryCooldowns = ConcurrentHashMap<String, BackoffState>()
    private val lastPeerIdentityPollMs = ConcurrentHashMap<Int, Long>()
    private val lastRekeySentMs = ConcurrentHashMap<Int, Long>()
    private val lastChatRealignMs = ConcurrentHashMap<Int, Long>()
    private val lastBundleSyncMsByUser = ConcurrentHashMap<Int, Long>()
    private val realigningGroups = ConcurrentHashMap.newKeySet<Int>()
    private val serverIdentityMismatchUsers = ConcurrentHashMap<Int, Boolean>()

    @Volatile
    private var lastBgSecurityRefreshMs: Long = 0L
    @Volatile
    private var identityKeysEndpointDisabledAtMs: Long = 0L
    @Volatile
    private var lastAutoRotateMs: Long = 0L

    enum class BundleSyncStatus {
        OK,
        UPLOADED,
        SERVER_MISMATCH,
        NETWORK_ERROR,
        IN_MEMORY_FALLBACK_BLOCKED
    }

    enum class RealignStep {
        CHECKING_LOCAL_KEYS,
        CHECKING_SERVER_BUNDLE,
        SYNCING_DISTRIBUTIONS,
        CHECKING_PEER_IDENTITY,
        RENEGOTIATING_SESSION,
        DISTRIBUTING_SENDER_KEY,
        REQUESTING_PEER_KEYS,
        COMPLETED,
        BLOCKED_PEER_KEY_CHANGED,
        BLOCKED_LOCAL_SERVER_MISMATCH,
        FAILED_NETWORK
    }

    enum class RealignStatus {
        ALIGNED,
        AUTO_REPAIRED,
        RECOVERY_REQUESTED,
        BLOCKED_PEER_KEY_CHANGED,
        BLOCKED_SERVER_MISMATCH,
        PEER_BUNDLE_MISSING,
        NETWORK_ERROR
    }

    data class ChatRealignResult(
        val status: RealignStatus,
        val repairedSteps: List<String> = emptyList(),
        val blockedPeerIds: List<Int> = emptyList(),
        val peerBundleMissing: Boolean = false,
        val serverIdentityMismatch: Boolean = false
    )

    data class DistSyncResult(
        val ok: Boolean,
        val ackedCount: Int = 0,
        val appliedCount: Int = 0,
        val deferredCount: Int = 0,
        val maxSeenDistId: Long = 0L
    )

    private enum class RecoveryVerifyStatus {
        VALID,
        INVALID,
        BLOCKED_TOFU,
        NETWORK_ERROR
    }

    private data class RecoveryVerifyOutcome(
        val status: RecoveryVerifyStatus,
        val request: KeyRecoveryRequestPayload? = null
    )

    data class KeyRecoveryRequestPayload(
        val type: String,
        val groupId: Int,
        val requesterId: Int,
        val failedChainId: Int = 0,
        val resetPairwise: Boolean = true,
        val timestamp: Long = System.currentTimeMillis(),
        val sigB64: String = ""
    )

    data class IdentityChangedNotice(
        val type: String = DIST_TYPE_IDENTITY_CHANGED,
        val userId: Int,
        val ikSignPubB64: String,
        val ikDhPubB64: String,
        val ikDhSigB64: String,
        val ikDhSigV2B64: String? = null,
        val timestamp: Long = System.currentTimeMillis()
    )

    data class PairwiseResult(
        val ready: Boolean,
        val keyChanged: Boolean = false,
        val fallbackNoBundle: Boolean = false,
        val networkError: Boolean = false
    )

    data class GroupKeyResult(
        val ready: Boolean,
        val blockedPeers: List<Int> = emptyList(),
        val networkError: Boolean = false
    )

    data class FanOutEncryptResult(
        val primaryEnvelope: String = "",
        val envelopesJson: String? = null,
        val expectedDevices: String? = null,
        val blockedPeers: List<Int> = emptyList(),
        val networkError: Boolean = false
    ) {
        val ready: Boolean get() = primaryEnvelope.isNotBlank() && blockedPeers.isEmpty() && !networkError
    }

    private fun prefUploadedBundle(userId: Int) = "e2ee_bundle_uploaded_v3_$userId"
    private fun prefUploadedSpkId(userId: Int) = "e2ee_uploaded_spk_id_$userId"
    private fun prefUploadedIkSign(userId: Int) = "e2ee_uploaded_ik_sign_$userId"
    private fun prefServerMismatch(userId: Int) = "e2ee_server_mismatch_$userId"
    private fun prefLastDistId(userId: Int) = "e2ee_last_dist_id_$userId"
    private fun prefLastSyncEventId(userId: Int) = "e2ee_last_sync_event_id_$userId"
    private fun prefPendingIdBroadcast(userId: Int) = "e2ee_pending_id_broadcast_$userId"
    private fun prefGroupMembers(groupId: Int) = "sk_members_$groupId"
    private fun prefGroupMemberDevices(groupId: Int) = "sk_member_devs_$groupId"
    private fun prefGroupEpoch(groupId: Int) = "sk_epoch_$groupId"
    private fun prefGroupPeerDist(groupId: Int, peerUserId: Int, peerDeviceNum: Int = 1) =
        if (peerDeviceNum <= 1) "sk_dist_${groupId}_$peerUserId" else "sk_dist_${groupId}_${peerUserId}_d$peerDeviceNum"
    private fun prefLastHealedMsgId(groupId: Int, peerUserId: Int) = "e2ee_last_healed_${groupId}_$peerUserId"
    private fun prefLastHealedAtMs(groupId: Int, peerUserId: Int) = "e2ee_last_healed_at_${groupId}_$peerUserId"
    private fun prefLastPeerRekeyTs(peerUserId: Int, peerDeviceNum: Int = 1) =
        if (peerDeviceNum <= 1) "e2ee_peer_rekey_ts_$peerUserId" else "e2ee_peer_rekey_ts_${peerUserId}_d$peerDeviceNum"
    private fun prefLastPeerRekeyDistId(peerUserId: Int, peerDeviceNum: Int = 1) =
        if (peerDeviceNum <= 1) "e2ee_peer_rekey_dist_$peerUserId" else "e2ee_peer_rekey_dist_${peerUserId}_d$peerDeviceNum"
    private fun prefLastPeerX3dhMsgId(peerUserId: Int, peerDeviceNum: Int = 1) =
        if (peerDeviceNum <= 1) "e2ee_peer_x3dh_mid_$peerUserId" else "e2ee_peer_x3dh_mid_${peerUserId}_d$peerDeviceNum"
    private fun prefLastIdNoticeDistId(peerUserId: Int, peerDeviceNum: Int = 1) =
        if (peerDeviceNum <= 1) "e2ee_peer_id_notice_dist_$peerUserId" else "e2ee_peer_id_notice_dist_${peerUserId}_d$peerDeviceNum"
    private fun prefLastRecoveryReqDistId(type: String, groupId: Int, peerUserId: Int, peerDeviceNum: Int = 1) =
        if (peerDeviceNum <= 1) "e2ee_rec_dist_${type}_${groupId}_$peerUserId" else "e2ee_rec_dist_${type}_${groupId}_${peerUserId}_d$peerDeviceNum"
    private fun prefRecoveryBackoff(cooldownKey: String) = "e2ee_rec_bo_${cooldownKey.replace(':', '_')}"
    private fun prefPeerLastGroupId(peerUserId: Int) = "e2ee_peer_last_gid_$peerUserId"

    private fun inboundAltSessionKey(peerUserId: Int, slot: Int = 0, peerDeviceNum: Int = 1): String {
        val devTag = if (peerDeviceNum <= 1) "$peerUserId" else "${peerUserId}_d$peerDeviceNum"
        return if (slot == 0) "pw_rx_$devTag" else "pw_rx_${devTag}_$slot"
    }

    private fun allAltSessionKeys(peerUserId: Int, peerDeviceNum: Int = 1): List<String> =
        (0 until ALT_SESSION_SLOTS).map { inboundAltSessionKey(peerUserId, it, peerDeviceNum) }

    private fun pushAltSessionLocked(peerUserId: Int, sessionJson: String?, peerDeviceNum: Int = 1) {
        if (sessionJson.isNullOrBlank()) return
        for (slot in (ALT_SESSION_SLOTS - 1) downTo 1) {
            val prev = DoubleRatchetHelper.exportSessionJson(inboundAltSessionKey(peerUserId, slot - 1, peerDeviceNum))
            if (prev != null) {
                DoubleRatchetHelper.importSessionJson(inboundAltSessionKey(peerUserId, slot, peerDeviceNum), prev)
            }
        }
        DoubleRatchetHelper.importSessionJson(inboundAltSessionKey(peerUserId, 0, peerDeviceNum), sessionJson)
    }

    fun getLastSyncEventId(context: Context, userId: Int): Long {
        if (userId <= 0) return 0L
        return try {
            SecurePrefs.get(context.applicationContext).getLong(prefLastSyncEventId(userId), 0L).coerceAtLeast(0L)
        } catch (_: Exception) {
            0L
        }
    }

    fun advanceLastSyncEventId(context: Context, userId: Int, eventId: Long) {
        if (userId <= 0 || eventId <= 0L) return
        try {
            val prefs = SecurePrefs.get(context.applicationContext)
            val key = prefLastSyncEventId(userId)
            val prev = prefs.getLong(key, 0L)
            if (eventId > prev) {
                prefs.edit().putLong(key, eventId).apply()
            }
        } catch (_: Exception) {
        }
    }

    private fun logWarnDebug(msg: String) {
        if (BuildConfig.DEBUG) {
            try { Log.w(TAG, msg) } catch (_: Throwable) {}
        }
    }

    private fun logErrDebug(msg: String) {
        if (BuildConfig.DEBUG) {
            try { Log.e(TAG, msg) } catch (_: Throwable) {}
        }
    }

    private fun isInMemoryPrefsFallback(): Boolean {
        return try {
            SecurePrefs.isUsingInMemoryFallback()
        } catch (_: Throwable) {
            false
        }
    }

    private fun isIdentityKeysEndpointAvailable(nowMs: Long = System.currentTimeMillis()): Boolean {
        val disabledAt = identityKeysEndpointDisabledAtMs
        if (disabledAt <= 0L) return true
        return (nowMs - disabledAt) >= IDENTITY_ENDPOINT_RETRY_MS
    }

    private fun markIdentityKeysEndpointUnsupported(nowMs: Long = System.currentTimeMillis()) {
        identityKeysEndpointDisabledAtMs = nowMs
    }

    private fun recordFailedX3dh(peerUserId: Int, payloadHash: String) {
        val set = failedX3dhByPeer.computeIfAbsent(peerUserId) { LinkedHashSet() }
        synchronized(set) {
            set.remove(payloadHash)
            set.add(payloadHash)
            while (set.size > MAX_FAILED_X3DH_PER_PEER) {
                val first = set.firstOrNull() ?: break
                set.remove(first)
            }
        }
    }

    private fun isFailedX3dh(peerUserId: Int, payloadHash: String): Boolean {
        val set = failedX3dhByPeer[peerUserId] ?: return false
        synchronized(set) {
            return set.contains(payloadHash)
        }
    }

    private fun clearFailedX3dhForPeer(peerUserId: Int) {
        failedX3dhByPeer.remove(peerUserId)
    }

    private fun computeAdaptiveBackoffMs(attempts: Int): Long {
        return PollingPowerPolicy.computeDistBackoffMs(attempts)
    }

    private fun loadRecoveryBackoff(appCtx: Context?, cooldownKey: String): BackoffState {
        recoveryCooldowns[cooldownKey]?.let { return it }
        if (appCtx == null) return BackoffState()
        return try {
            val raw = SecurePrefs.get(appCtx).getString(prefRecoveryBackoff(cooldownKey), null) ?: return BackoffState()
            val parsed = gson.fromJson(raw, BackoffState::class.java) ?: BackoffState()
            recoveryCooldowns[cooldownKey] = parsed
            parsed
        } catch (_: Exception) {
            BackoffState()
        }
    }

    private fun saveRecoveryBackoff(appCtx: Context?, cooldownKey: String, state: BackoffState) {
        recoveryCooldowns[cooldownKey] = state
        if (appCtx == null) return
        try {
            SecurePrefs.get(appCtx).edit().putString(prefRecoveryBackoff(cooldownKey), gson.toJson(state)).commit()
        } catch (_: Exception) {
        }
    }

    private fun clearRecoveryBackoff(appCtx: Context?, cooldownKey: String) {
        recoveryCooldowns.remove(cooldownKey)
        if (appCtx == null) return
        try {
            SecurePrefs.get(appCtx).edit().remove(prefRecoveryBackoff(cooldownKey)).commit()
        } catch (_: Exception) {
        }
    }

    fun getLastDistId(context: Context, userId: Int): Long {
        if (userId <= 0) return 0L
        return try {
            SecurePrefs.get(context.applicationContext).getLong(prefLastDistId(userId), 0L).coerceAtLeast(0L)
        } catch (_: Exception) {
            0L
        }
    }

    fun advanceLastDistId(context: Context, userId: Int, distId: Long) {
        if (userId <= 0 || distId <= 0L) return
        try {
            val prefs = SecurePrefs.get(context.applicationContext)
            val key = prefLastDistId(userId)
            val prev = prefs.getLong(key, 0L)
            if (distId > prev) {
                prefs.edit().putLong(key, distId).apply()
            }
        } catch (_: Exception) {
        }
    }

    fun hasServerIdentityMismatch(userId: Int): Boolean =
        serverIdentityMismatchUsers[userId] == true

    fun hasServerIdentityMismatch(context: Context, userId: Int): Boolean {
        if (serverIdentityMismatchUsers[userId] == true) return true
        return try {
            val persisted = SecurePrefs.get(context.applicationContext).getBoolean(prefServerMismatch(userId), false)
            if (persisted) serverIdentityMismatchUsers[userId] = true
            persisted
        } catch (_: Exception) {
            false
        }
    }

    private fun setServerIdentityMismatch(appCtx: Context, userId: Int, mismatch: Boolean) {
        if (mismatch) {
            serverIdentityMismatchUsers[userId] = true
        } else {
            serverIdentityMismatchUsers.remove(userId)
        }
        try {
            val ed = SecurePrefs.get(appCtx).edit()
            if (mismatch) ed.putBoolean(prefServerMismatch(userId), true) else ed.remove(prefServerMismatch(userId))
            ed.commit()
        } catch (_: Exception) {
        }
    }

    /**
     * Pulisce tutte le cache RAM e stati transitori E2EE (invocato su logout, cambio account e panic wipe).
     */
    fun clearAllRuntimeCaches() {
        syncingBundles.clear()
        distSyncInFlight.set(false)
        failedX3dhByPeer.clear()
        distItemBackoff.clear()
        recoveryCooldowns.clear()
        lastPeerIdentityPollMs.clear()
        lastRekeySentMs.clear()
        lastChatRealignMs.clear()
        lastBundleSyncMsByUser.clear()
        realigningGroups.clear()
        serverIdentityMismatchUsers.clear()
        lastBgSecurityRefreshMs = 0L
        identityKeysEndpointDisabledAtMs = 0L
        lastAutoRotateMs = 0L
        try { DoubleRatchetHelper.clearRuntimeCaches() } catch (_: Throwable) {}
        try { SenderKeyHelper.clearRuntimeCaches() } catch (_: Throwable) {}
        try { X3dhHelper.clearRuntimeCaches() } catch (_: Throwable) {}
        try { IdentityKeyManager.clearRuntimeCaches() } catch (_: Throwable) {}
    }

    internal fun clearTransientStateForTests() {
        clearAllRuntimeCaches()
    }

    fun markMessagesHealedUpTo(context: Context, groupId: Int, peerUserId: Int, maxMessageId: Int) {
        if (groupId <= 0 || peerUserId <= 0 || maxMessageId <= 0) return
        val prefs = SecurePrefs.get(context.applicationContext)
        val key = prefLastHealedMsgId(groupId, peerUserId)
        val prev = prefs.getInt(key, 0)
        val editor = prefs.edit()
        if (maxMessageId > prev) {
            editor.putInt(key, maxMessageId)
        }
        editor.putLong(prefLastHealedAtMs(groupId, peerUserId), System.currentTimeMillis()).commit()
    }

    fun syncPreKeyBundleAsync(context: Context, userId: Int, forceCheck: Boolean = false) {
        if (userId <= 0) return
        val now = System.currentTimeMillis()
        val last = lastBundleSyncMsByUser[userId] ?: 0L
        if (!forceCheck && last > 0L && (now - last) < BUNDLE_SYNC_MIN_INTERVAL_MS) return
        val appCtx = context.applicationContext
        if (!syncingBundles.add(userId)) return

        scope.launch {
            try {
                IdentityKeyManager.init(appCtx)
                X3dhHelper.init(appCtx)
                SenderKeyHelper.init(appCtx)
                val status = verifyAndSyncLocalBundleWithServerSync(
                    context = appCtx,
                    userId = userId,
                    forceRotate = false,
                    allowOverwriteDifferentServerIdentity = false
                )
                if (status != BundleSyncStatus.NETWORK_ERROR) {
                    lastBundleSyncMsByUser[userId] = System.currentTimeMillis()
                }
                if (status == BundleSyncStatus.OK || status == BundleSyncStatus.UPLOADED) {
                    retryPendingIdentityBroadcastIfNeeded(appCtx, userId)
                }
            } catch (e: Exception) {
                logWarnDebug("Sincronizzazione PreKeyBundle non completata: ${e.message}")
            } finally {
                syncingBundles.remove(userId)
            }
        }
    }

    private fun isPairwiseRekeyControlJson(decrypted: String): Boolean {
        val trimmed = decrypted.trim()
        if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return false
        return try {
            val obj = gson.fromJson(trimmed, JsonObject::class.java)
            obj?.get("type")?.asString == DIST_TYPE_PAIRWISE_REKEY
        } catch (_: Exception) {
            false
        }
    }

    /**
     * Sincronizza le distribuzioni chiavi dal server senza mai tenere lock durante l'I/O di rete.
     */
    fun syncDistributionsDetailed(context: Context, userId: Int, groupId: Int = 0): DistSyncResult {
        if (userId <= 0) return DistSyncResult(ok = false)
        val appCtx = context.applicationContext
        IdentityKeyManager.init(appCtx)
        X3dhHelper.init(appCtx)
        SenderKeyHelper.init(appCtx)

        if (!distSyncInFlight.compareAndSet(false, true)) {
            return DistSyncResult(ok = true, ackedCount = 0, appliedCount = 0, deferredCount = 0)
        }

        return try {
            val resp = ApiClient.instance.fetchKeyDistributions(
                userId = userId,
                groupId = groupId
            ).execute()
            if (!resp.isSuccessful || resp.body()?.status != "success") {
                return DistSyncResult(ok = false)
            }

            val items = resp.body()?.data.orEmpty()
            if (items.isEmpty()) {
                return DistSyncResult(ok = true)
            }

            val now = System.currentTimeMillis()
            val ackedIds = ArrayList<Long>(items.size)
            var appliedCount = 0
            var deferredCount = 0
            var firstDeferredId = Long.MAX_VALUE
            var allSucceeded = true
            val prefs = SecurePrefs.get(appCtx)

            for (item in items) {
                if (item.groupId > 0 && item.senderId > 0) {
                    prefs.edit().putInt(prefPeerLastGroupId(item.senderId), item.groupId).apply()
                }

                // Respect per-item exponential backoff for items stuck on TOFU or transient errors
                val bo = distItemBackoff[item.id]
                if (bo != null && now < bo.nextAllowedAtMs) {
                    deferredCount++
                    firstDeferredId = minOf(firstDeferredId, item.id)
                    continue
                }

                val myDeviceNum = IdentityKeyManager.getMyDeviceNum(appCtx, userId)
                val senderDevNum = item.senderDeviceNum.coerceAtLeast(1)

                when (item.distType) {
                    DIST_TYPE_IDENTITY_CHANGED -> {
                        val handled = handleIdentityChangedNotice(appCtx, item.senderId, item.payload, item.id, senderDevNum)
                        ackedIds.add(item.id)
                        distItemBackoff.remove(item.id)
                        if (handled) appliedCount++
                    }
                    DIST_TYPE_DEVICE_CERT_READY -> {
                        ackedIds.add(item.id)
                        distItemBackoff.remove(item.id)
                        refreshMyDeviceCertStatusAsync(appCtx, userId)
                        appliedCount++
                    }
                    DIST_TYPE_HISTORY_SYNC -> {
                        if (item.senderId == userId && senderDevNum != myDeviceNum) {
                            val decrypted = decryptPairwiseMessage(
                                context = appCtx,
                                myUserId = userId,
                                peerUserId = item.senderId,
                                drPayload = item.payload,
                                distributionId = item.id,
                                peerDeviceNum = senderDevNum
                            )
                            if (decrypted != null) {
                                ackedIds.add(item.id)
                                distItemBackoff.remove(item.id)
                                if (importHistorySyncPayload(appCtx, decrypted)) {
                                    appliedCount++
                                }
                            } else {
                                scheduleDistItemBackoff(item.id, now)
                                deferredCount++
                                firstDeferredId = minOf(firstDeferredId, item.id)
                                allSucceeded = false
                            }
                        } else {
                            ackedIds.add(item.id)
                            distItemBackoff.remove(item.id)
                        }
                    }
                    DIST_TYPE_SENDER_KEY_REQUEST -> {
                        val outcome = verifyRecoveryRequestDetailed(
                            context = appCtx,
                            expectedSenderId = item.senderId,
                            payloadJson = item.payload,
                            expectedGroupId = item.groupId,
                            myUserId = userId,
                            expectedType = DIST_TYPE_SENDER_KEY_REQUEST,
                            distributionId = item.id,
                            expectedSenderDeviceNum = senderDevNum
                        )
                        when (outcome.status) {
                            RecoveryVerifyStatus.VALID -> {
                                ackedIds.add(item.id)
                                distItemBackoff.remove(item.id)
                                val req = outcome.request
                                if (req != null && req.groupId > 0) {
                                    clearFailedX3dhForPeer(item.senderId)
                                    if (fulfillSenderKeyRequestSync(appCtx, userId, req, item.epoch, senderDevNum)) {
                                        appliedCount++
                                    }
                                }
                            }
                            RecoveryVerifyStatus.INVALID -> {
                                ackedIds.add(item.id)
                                distItemBackoff.remove(item.id)
                            }
                            RecoveryVerifyStatus.BLOCKED_TOFU,
                            RecoveryVerifyStatus.NETWORK_ERROR -> {
                                allSucceeded = false
                                deferredCount++
                                firstDeferredId = minOf(firstDeferredId, item.id)
                                scheduleDistItemBackoff(item.id, now)
                                logWarnDebug("sender_key_request id=${item.id} mantenuta in coda (${outcome.status})")
                            }
                        }
                    }
                    DIST_TYPE_PAIRWISE_REKEY_REQUEST -> {
                        val outcome = verifyRecoveryRequestDetailed(
                            context = appCtx,
                            expectedSenderId = item.senderId,
                            payloadJson = item.payload,
                            expectedGroupId = item.groupId,
                            myUserId = userId,
                            expectedType = DIST_TYPE_PAIRWISE_REKEY_REQUEST,
                            distributionId = item.id,
                            expectedSenderDeviceNum = senderDevNum
                        )
                        when (outcome.status) {
                            RecoveryVerifyStatus.VALID -> {
                                ackedIds.add(item.id)
                                distItemBackoff.remove(item.id)
                                val req = outcome.request
                                if (req != null && req.requesterId == item.senderId) {
                                    clearFailedX3dhForPeer(item.senderId)
                                    val resolvedGid = if (req.groupId > 0) req.groupId else prefs.getInt(prefPeerLastGroupId(item.senderId), 0)
                                    val res = renegotiatePairwiseSessionSync(
                                        context = appCtx,
                                        myUserId = userId,
                                        peerUserId = item.senderId,
                                        groupId = resolvedGid,
                                        verifyBundle = false,
                                        respectAdaptiveCooldown = true,
                                        peerDeviceNum = senderDevNum
                                    )
                                    if (res.ready) appliedCount++
                                }
                            }
                            RecoveryVerifyStatus.INVALID -> {
                                ackedIds.add(item.id)
                                distItemBackoff.remove(item.id)
                            }
                            RecoveryVerifyStatus.BLOCKED_TOFU,
                            RecoveryVerifyStatus.NETWORK_ERROR -> {
                                allSucceeded = false
                                deferredCount++
                                firstDeferredId = minOf(firstDeferredId, item.id)
                                scheduleDistItemBackoff(item.id, now)
                                logWarnDebug("pairwise_rekey_request id=${item.id} mantenuta in coda (${outcome.status})")
                            }
                        }
                    }
                    DIST_TYPE_SENDER_KEY, DIST_TYPE_PAIRWISE_REKEY -> {
                        val isExplicitPairwiseRekey = item.distType == DIST_TYPE_PAIRWISE_REKEY
                        val decrypted = decryptPairwiseMessage(
                            context = appCtx,
                            myUserId = userId,
                            peerUserId = item.senderId,
                            drPayload = item.payload,
                            forcePreferIncomingHandshake = isExplicitPairwiseRekey,
                            distributionId = item.id,
                            peerDeviceNum = senderDevNum
                        )
                        if (decrypted != null) {
                            clearFailedX3dhForPeer(item.senderId)
                            distItemBackoff.remove(item.id)
                            ackedIds.add(item.id)
                            if (isExplicitPairwiseRekey) {
                                if (isPairwiseRekeyControlJson(decrypted)) {
                                    appliedCount++
                                    clearRecoveryBackoffForPeer(appCtx, item.senderId)
                                }
                            } else {
                                val peerTrust = IdentityKeyManager.getTrustedIdentity(appCtx, item.senderId, senderDevNum)
                                val imported = SenderKeyHelper.importDistributionJson(
                                    json = decrypted,
                                    expectedGroupId = item.groupId,
                                    expectedSenderId = item.senderId,
                                    myUserId = userId,
                                    pinnedIkSignPubB64 = peerTrust?.ikSignPubB64,
                                    expectedSenderDeviceNum = senderDevNum,
                                    myDeviceNum = myDeviceNum
                                )
                                if (imported) {
                                    appliedCount++
                                    clearRecoveryBackoffForPeer(appCtx, item.senderId, item.groupId)
                                } else {
                                    logWarnDebug("Distribuzione sender_key id=${item.id} scartata (origine/firma non valida)")
                                }
                            }
                        } else {
                            val senderBlockedByTofu = item.senderId != userId &&
                                !IdentityKeyManager.isIdentityAllowedForSend(appCtx, item.senderId, senderDevNum)
                            if (senderBlockedByTofu) {
                                allSucceeded = false
                                deferredCount++
                                firstDeferredId = minOf(firstDeferredId, item.id)
                                scheduleDistItemBackoff(item.id, now)
                                logWarnDebug("Distribuzione key id=${item.id} in attesa di conferma TOFU")
                            } else {
                                ackedIds.add(item.id)
                                distItemBackoff.remove(item.id)
                                val targetGroupId = if (item.groupId > 0) item.groupId else prefs.getInt(prefPeerLastGroupId(item.senderId), 0)
                                if (targetGroupId > 0 && !(item.senderId == userId && senderDevNum == myDeviceNum)) {
                                    maybeRotateLocalPreKeysQuietly(appCtx, userId)
                                    val reqType = if (isExplicitPairwiseRekey) DIST_TYPE_PAIRWISE_REKEY_REQUEST else DIST_TYPE_SENDER_KEY_REQUEST
                                    sendRecoveryRequestSync(
                                        appCtx = appCtx,
                                        myUserId = userId,
                                        peerUserId = item.senderId,
                                        groupId = targetGroupId,
                                        type = reqType,
                                        resetPairwise = true,
                                        peerDeviceNum = senderDevNum
                                    )
                                }
                                logWarnDebug("Distribuzione ${item.distType} id=${item.id} non decifrata; richiesta recovery")
                            }
                        }
                    }
                    else -> {
                        ackedIds.add(item.id)
                        distItemBackoff.remove(item.id)
                        logWarnDebug("Distribuzione id=${item.id} tipo non riconosciuto scartata")
                    }
                }
            }

            var safeCursor = 0L
            if (ackedIds.isNotEmpty()) {
                val ackResp = ApiClient.instance.ackKeyDistribution(
                    userId = userId,
                    distributionIdsJson = gson.toJson(ackedIds)
                ).execute()
                if (ackResp.isSuccessful && ackResp.body()?.status == "success") {
                    val maxAckedId = ackedIds.maxOrNull() ?: 0L
                    safeCursor = if (firstDeferredId == Long.MAX_VALUE) {
                        maxAckedId
                    } else {
                        minOf(maxAckedId, (firstDeferredId - 1L).coerceAtLeast(0L))
                    }
                    if (safeCursor > 0L) {
                        advanceLastDistId(appCtx, userId, safeCursor)
                    }
                } else {
                    allSucceeded = false
                }
            }

            DistSyncResult(
                ok = allSucceeded,
                ackedCount = ackedIds.size,
                appliedCount = appliedCount,
                deferredCount = deferredCount,
                maxSeenDistId = safeCursor
            )
        } catch (e: Exception) {
            logWarnDebug("Errore syncDistributions: ${e.message}")
            DistSyncResult(ok = false)
        } finally {
            distSyncInFlight.set(false)
        }
    }

    private fun scheduleDistItemBackoff(distId: Long, nowMs: Long) {
        val prev = distItemBackoff[distId] ?: BackoffState()
        val nextAttempts = prev.attempts + 1
        val delayMs = computeAdaptiveBackoffMs(nextAttempts)
        distItemBackoff[distId] = BackoffState(
            attempts = nextAttempts,
            nextAllowedAtMs = nowMs + delayMs
        )
    }

    private fun clearRecoveryBackoffForPeer(appCtx: Context, peerUserId: Int, groupId: Int = 0) {
        val prefixes = if (groupId > 0) {
            listOf(
                "$DIST_TYPE_SENDER_KEY_REQUEST:$groupId:$peerUserId",
                "$DIST_TYPE_PAIRWISE_REKEY_REQUEST:$groupId:$peerUserId"
            )
        } else {
            recoveryCooldowns.keys.filter { it.endsWith(":$peerUserId") }
        }
        prefixes.forEach { clearRecoveryBackoff(appCtx, it) }
    }

    /**
     * Ritorna `true` solo se almeno una distribuzione ha aggiornato lo stato locale (zero redraw inutili).
     */
    fun syncDistributions(context: Context, userId: Int, groupId: Int = 0): Boolean {
        return syncDistributionsDetailed(context, userId, groupId).appliedCount > 0
    }

    fun syncDistributionsAsync(
        context: Context,
        userId: Int,
        groupId: Int = 0,
        onComplete: ((Boolean) -> Unit)? = null
    ) {
        if (userId <= 0) {
            onComplete?.invoke(false)
            return
        }
        val appCtx = context.applicationContext
        scope.launch {
            val changed = syncDistributions(appCtx, userId, groupId)
            if (onComplete != null) {
                withContext(Dispatchers.Main) {
                    onComplete(changed)
                }
            }
        }
    }

    private fun toRemoteBundle(data: PreKeyBundleData): IdentityKeyManager.RemotePreKeyBundle {
        return IdentityKeyManager.RemotePreKeyBundle(
            userId = data.userId,
            ikSignPubB64 = data.identitySignKey,
            ikDhPubB64 = data.identityDhKey,
            ikDhSigB64 = data.identityDhSig,
            ikDhSigV2B64 = data.identityDhSigV2,
            spkId = data.spkId,
            spkPubB64 = data.spkPub,
            spkSigB64 = data.spkSig,
            spkCreatedAt = data.spkCreatedAt,
            opkId = data.opkId,
            opkPubB64 = data.opkPub,
            deviceNum = data.deviceNum.coerceAtLeast(1),
            authByDeviceNum = data.authByDeviceNum,
            authCertSig = data.authCertSig,
            authCertTs = data.authCertTs,
            platform = data.platform,
            isPrimary = data.isPrimary ?: (data.deviceNum <= 1)
        )
    }

    /**
     * Fetches active device PreKey bundles for [userIds] (may include [myUserId]; server excludes caller device).
     * Returns null on network/server failure; empty list if no devices exist.
     */
    fun fetchDeviceBundlesSync(
        context: Context,
        myUserId: Int,
        userIds: List<Int>,
        excludePairs: Set<String> = emptySet(),
        popOpk: Boolean = true
    ): List<IdentityKeyManager.RemotePreKeyBundle>? {
        val cleanIds = userIds.filter { it > 0 }.distinct()
        if (myUserId <= 0 || cleanIds.isEmpty()) return emptyList()
        return try {
            val resp = ApiClient.instance.getDeviceBundles(
                userId = myUserId,
                userIds = cleanIds.joinToString(","),
                excludePairs = excludePairs.takeIf { it.isNotEmpty() }?.joinToString(","),
                popOpk = if (popOpk) 1 else 0
            ).execute()
            if (!resp.isSuccessful || resp.body()?.status != "success") {
                return null
            }
            val list = resp.body()?.data?.devices.orEmpty().map { toRemoteBundle(it) }
            // Sort primary devices first so CC-DEV-CERT-v1 verification sees the pinned primary first
            list.sortedWith(compareBy<IdentityKeyManager.RemotePreKeyBundle> { it.userId }.thenBy { it.deviceNum })
        } catch (e: Exception) {
            logWarnDebug("Errore fetchDeviceBundlesSync: ${e.message}")
            null
        }
    }

    private fun fetchRemoteBundleSync(myUserId: Int, peerUserId: Int, peerDeviceNum: Int = 1): Pair<IdentityKeyManager.RemotePreKeyBundle?, PairwiseResult?> {
        return try {
            if (peerDeviceNum > 1 || peerUserId == myUserId) {
                val devResp = ApiClient.instance.getDeviceBundles(
                    userId = myUserId,
                    userIds = "$peerUserId",
                    popOpk = 1
                ).execute()
                if (!devResp.isSuccessful || devResp.body()?.status != "success") {
                    return null to PairwiseResult(ready = false, fallbackNoBundle = true)
                }
                val match = devResp.body()?.data?.devices.orEmpty()
                    .firstOrNull { it.userId == peerUserId && it.deviceNum.coerceAtLeast(1) == peerDeviceNum }
                    ?: return null to PairwiseResult(ready = false, fallbackNoBundle = true)
                return toRemoteBundle(match) to null
            }

            val bundleResp = ApiClient.instance.getPrekeyBundle(
                userId = myUserId,
                targetUserId = peerUserId
            ).execute()

            if (!bundleResp.isSuccessful || bundleResp.body()?.status != "success" || bundleResp.body()?.data == null) {
                return null to PairwiseResult(ready = false, fallbackNoBundle = true)
            }

            toRemoteBundle(bundleResp.body()!!.data!!) to null
        } catch (e: Exception) {
            logWarnDebug("Errore fetchRemoteBundleSync per peer=$peerUserId dev=$peerDeviceNum: ${e.message}")
            null to PairwiseResult(ready = false, networkError = true)
        }
    }

    fun ensurePairwiseSessionSync(
        context: Context,
        myUserId: Int,
        peerUserId: Int
    ): PairwiseResult = ensurePairwiseSessionForDeviceSync(context, myUserId, peerUserId, 1, null)

    fun ensurePairwiseSessionForDeviceSync(
        context: Context,
        myUserId: Int,
        peerUserId: Int,
        peerDeviceNum: Int,
        remoteBundleOpt: IdentityKeyManager.RemotePreKeyBundle? = null
    ): PairwiseResult {
        val effDev = peerDeviceNum.coerceAtLeast(1)
        val appCtx = context.applicationContext
        val myDeviceNum = IdentityKeyManager.getMyDeviceNum(appCtx, myUserId)
        if (myUserId <= 0 || peerUserId <= 0 || (myUserId == peerUserId && effDev == myDeviceNum)) {
            return PairwiseResult(ready = false)
        }
        val sessionKey = DoubleRatchetHelper.pairwiseSessionKey(peerUserId, effDev)

        synchronized(pairwiseLock) {
            val existingTrust = IdentityKeyManager.getTrustedIdentity(appCtx, peerUserId, effDev)
            if (existingTrust?.trustState == TrustedIdentityEntity.STATE_KEY_CHANGED) {
                return PairwiseResult(ready = false, keyChanged = true)
            }
            if (DoubleRatchetHelper.hasHealthySendSession(sessionKey) &&
                IdentityKeyManager.isIdentityAllowedForSend(appCtx, peerUserId, effDev)
            ) {
                return PairwiseResult(ready = true)
            }
        }

        val remoteBundle = remoteBundleOpt ?: run {
            val (fetched, err) = fetchRemoteBundleSync(myUserId, peerUserId, effDev)
            if (fetched == null) {
                return err ?: PairwiseResult(ready = false, networkError = true)
            }
            fetched
        }

        if (!IdentityKeyManager.verifyRemoteBundle(remoteBundle)) {
            logErrDebug("Verifica crittografica PreKeyBundle fallita per peer=$peerUserId dev=$effDev")
            return PairwiseResult(ready = false)
        }

        return synchronized(pairwiseLock) {
            val tofu = IdentityKeyManager.evaluateOrPinIdentity(
                context = appCtx,
                peerUserId = peerUserId,
                ikSignPubB64 = remoteBundle.ikSignPubB64,
                ikDhPubB64 = remoteBundle.ikDhPubB64,
                deviceNum = effDev,
                authByDeviceNum = remoteBundle.authByDeviceNum,
                authCertSig = remoteBundle.authCertSig,
                authCertTs = remoteBundle.authCertTs,
                platform = remoteBundle.platform,
                isPrimary = remoteBundle.isPrimary ?: (effDev == 1)
            )
            if (!tofu.allowed || tofu.keyChanged) {
                if (tofu.keyChanged) {
                    DoubleRatchetHelper.resetSessionKeepVault(sessionKey)
                    notifyIdentityKeyChanged(appCtx, peerUserId)
                }
                return PairwiseResult(ready = false, keyChanged = true)
            }

            if (DoubleRatchetHelper.hasHealthySendSession(sessionKey)) {
                return PairwiseResult(ready = true)
            }

            val initiated = X3dhHelper.initiateSession(
                myUserId = myUserId,
                remoteBundle = remoteBundle,
                sessionAliasKey = sessionKey,
                context = appCtx,
                myDeviceNum = myDeviceNum
            )
            PairwiseResult(ready = (initiated != null))
        }
    }

    /**
     * Multi-device 1-to-1 fan-out: encrypts [plaintext] for EVERY active device of [peerUserId]
     * AND every active sibling device of [myUserId] (excluding caller's own device).
     */
    fun encryptPrivateFanOutSync(
        context: Context,
        myUserId: Int,
        peerUserId: Int,
        plaintext: String
    ): FanOutEncryptResult {
        if (myUserId <= 0 || peerUserId <= 0) {
            return FanOutEncryptResult(networkError = true)
        }
        val appCtx = context.applicationContext
        val myDeviceNum = IdentityKeyManager.getMyDeviceNum(appCtx, myUserId)

        // Probe active devices without popping OPKs first so existing sessions never waste OPKs
        val probeDevices = fetchDeviceBundlesSync(
            context = appCtx,
            myUserId = myUserId,
            userIds = listOf(myUserId, peerUserId),
            excludePairs = emptySet(),
            popOpk = false
        )

        if (probeDevices == null) {
            // Fallback to legacy single-device path if server doesn't support get_device_bundles yet
            val pwRes = ensurePairwiseSessionForDeviceSync(appCtx, myUserId, peerUserId, 1, null)
            if (pwRes.keyChanged) return FanOutEncryptResult(blockedPeers = listOf(peerUserId))
            if (!pwRes.ready) return FanOutEncryptResult(networkError = true)
            val dr = synchronized(pairwiseLock) {
                DoubleRatchetHelper.encryptMessage(DoubleRatchetHelper.pairwiseSessionKey(peerUserId, 1), plaintext)
            } ?: return FanOutEncryptResult(networkError = true)
            val map = linkedMapOf("$peerUserId:1" to dr)
            return FanOutEncryptResult(
                primaryEnvelope = dr,
                envelopesJson = gson.toJson(map),
                expectedDevices = "$peerUserId:1"
            )
        }

        // Determine which devices need a fresh X3DH bundle with OPK popped
        val targetTargets = probeDevices.filter { !(it.userId == myUserId && it.deviceNum == myDeviceNum) }
        val excludePairs = targetTargets
            .filter { DoubleRatchetHelper.hasPairwiseSession(it.userId, it.deviceNum) }
            .map { "${it.userId}:${it.deviceNum}" }
            .toSet()

        val devicesNeedingOpk = targetTargets.any { !excludePairs.contains("${it.userId}:${it.deviceNum}") }
        val bundles = if (devicesNeedingOpk) {
            fetchDeviceBundlesSync(
                context = appCtx,
                myUserId = myUserId,
                userIds = listOf(myUserId, peerUserId),
                excludePairs = excludePairs,
                popOpk = true
            ) ?: probeDevices
        } else {
            probeDevices
        }

        val bundleMap = bundles.associateBy { "${it.userId}:${it.deviceNum}" }
        val allTargets = (targetTargets.map { "${it.userId}:${it.deviceNum}" } + bundleMap.keys)
            .distinct()
            .filter { it != "$myUserId:$myDeviceNum" }

        if (allTargets.isEmpty()) {
            // Peer has no registered device keys yet; fail gracefully so outbox retries
            return FanOutEncryptResult(networkError = true)
        }

        val blocked = mutableListOf<Int>()
        val envelopes = LinkedHashMap<String, String>()
        var hadNetErr = false

        for (targetKey in allTargets) {
            val parts = targetKey.split(":")
            val targetUid = parts.getOrNull(0)?.toIntOrNull() ?: continue
            val targetDev = parts.getOrNull(1)?.toIntOrNull() ?: 1
            val bundle = bundleMap[targetKey] ?: probeDevices.firstOrNull { it.userId == targetUid && it.deviceNum == targetDev }

            val pwRes = ensurePairwiseSessionForDeviceSync(appCtx, myUserId, targetUid, targetDev, bundle)
            if (pwRes.keyChanged) {
                blocked.add(targetUid)
                continue
            }
            if (!pwRes.ready) {
                hadNetErr = true
                continue
            }
            val encrypted = synchronized(pairwiseLock) {
                DoubleRatchetHelper.encryptMessage(
                    DoubleRatchetHelper.pairwiseSessionKey(targetUid, targetDev),
                    plaintext
                )
            }
            if (encrypted != null) {
                envelopes[targetKey] = encrypted
            } else {
                hadNetErr = true
            }
        }

        if (blocked.isNotEmpty()) {
            return FanOutEncryptResult(blockedPeers = blocked.distinct())
        }
        val primaryEnvelope = envelopes["$peerUserId:1"]
            ?: envelopes.entries.firstOrNull { it.key.startsWith("$peerUserId:") }?.value
            ?: envelopes.values.firstOrNull()
            ?: ""
        if (primaryEnvelope.isBlank() || envelopes.isEmpty()) {
            return FanOutEncryptResult(networkError = true)
        }
        val expectedDevices = allTargets.sorted().joinToString(",")
        return FanOutEncryptResult(
            primaryEnvelope = primaryEnvelope,
            envelopesJson = gson.toJson(envelopes),
            expectedDevices = expectedDevices,
            networkError = hadNetErr && envelopes.size < allTargets.size
        )
    }

    /**
     * Controllo puramente locale (zero rete) per verificare se la SenderKey di gruppo
     * è già stata creata e distribuita a tutti i membri noti nell'epoca corrente.
     */
    fun canEncryptGroupLocallyFast(
        context: Context,
        myUserId: Int,
        groupId: Int,
        members: List<GroupMember>,
        membershipEpoch: Int
    ): Boolean {
        if (myUserId <= 0 || groupId <= 0) return false
        val appCtx = context.applicationContext
        val myDeviceNum = IdentityKeyManager.getMyDeviceNum(appCtx, myUserId)
        if (!SenderKeyHelper.hasOwnSenderKey(groupId, myUserId, myDeviceNum)) return false

        val prefs = SecurePrefs.get(appCtx)
        val currentMemberIds = members.map { it.userId }.filter { it > 0 }.toSortedSet()
        val prevMembersStr = prefs.getString(prefGroupMembers(groupId), null)
        val prevMemberIds = prevMembersStr
            ?.split(",")
            ?.mapNotNull { it.trim().toIntOrNull() }
            ?.toSet()
            ?: emptySet()
        val prevEpoch = prefs.getInt(prefGroupEpoch(groupId), -1)

        val effectiveMemberIds = if (currentMemberIds.isNotEmpty()) currentMemberIds else prevMemberIds
        if (effectiveMemberIds.isEmpty()) return false

        if (currentMemberIds.isNotEmpty()) {
            val membersRemoved = prevMemberIds.isNotEmpty() && (prevMemberIds - currentMemberIds).isNotEmpty()
            val epochIncreasedWithLoss = prevEpoch != -1 &&
                membershipEpoch > prevEpoch &&
                (membersRemoved || prevMemberIds.isEmpty() || currentMemberIds.size < prevMemberIds.size)
            if (membersRemoved || epochIncreasedWithLoss) return false
        } else if (prevEpoch != -1 && membershipEpoch != prevEpoch) {
            return false
        }

        val myState = SenderKeyHelper.getOrCreateMySenderKey(groupId, myUserId, myDeviceNum)
        val expectedToken = "${myState.chainId}:$membershipEpoch"
        val cachedDevKeys = prefs.getString(prefGroupMemberDevices(groupId), null)
            ?.split(",")
            ?.map { it.trim() }
            ?.filter { it.contains(":") }
            .orEmpty()
        if (cachedDevKeys.isNotEmpty()) {
            for (pair in cachedDevKeys) {
                val parts = pair.split(":")
                val uid = parts.getOrNull(0)?.toIntOrNull() ?: continue
                val dev = parts.getOrNull(1)?.toIntOrNull() ?: 1
                if (uid == myUserId && dev == myDeviceNum) continue
                val existingTrust = IdentityKeyManager.getTrustedIdentity(appCtx, uid, dev)
                if (existingTrust?.trustState == TrustedIdentityEntity.STATE_KEY_CHANGED) return false
                val sentToken = prefs.getString(prefGroupPeerDist(groupId, uid, dev), null)
                if (sentToken != expectedToken) return false
            }
            return true
        }
        for (memberId in effectiveMemberIds) {
            if (memberId <= 0 || memberId == myUserId) continue
            val existingTrust = IdentityKeyManager.getTrustedIdentity(appCtx, memberId, 1)
            if (existingTrust?.trustState == TrustedIdentityEntity.STATE_KEY_CHANGED) return false
            val sentToken = prefs.getString(prefGroupPeerDist(groupId, memberId, 1), null)
            if (sentToken != expectedToken) return false
        }
        return true
    }

    /**
     * Aggiorna in background distribuzioni chiavi e identità TOFU senza bloccare l'invio del messaggio.
     */
    fun refreshChatSecurityInBackgroundAsync(
        context: Context,
        myUserId: Int,
        peerIds: List<Int>,
        minIntervalMs: Long = 60_000L
    ) {
        if (myUserId <= 0) return
        val now = System.currentTimeMillis()
        if (now - lastBgSecurityRefreshMs < minIntervalMs) return
        lastBgSecurityRefreshMs = now
        val appCtx = context.applicationContext
        val peersSnapshot = peerIds.distinct()
        scope.launch {
            try {
                syncDistributionsDetailed(appCtx, myUserId, 0)
                if (peersSnapshot.isNotEmpty()) {
                    syncPeerIdentityKeysSync(
                        context = appCtx,
                        myUserId = myUserId,
                        peerIds = peersSnapshot,
                        minIntervalMs = minIntervalMs
                    )
                }
            } catch (e: Exception) {
                logWarnDebug("Refresh sicurezza E2EE in background non riuscito: ${e.message}")
            }
        }
    }

    fun ensureGroupSenderKeyDistributedSync(
        context: Context,
        myUserId: Int,
        groupId: Int,
        members: List<GroupMember>,
        membershipEpoch: Int,
        forceResetPairwise: Boolean = false,
        resetPairwiseForPeers: Set<Int> = emptySet()
    ): GroupKeyResult {
        if (myUserId <= 0 || groupId <= 0) {
            return GroupKeyResult(ready = false)
        }
        if (members.isEmpty()) {
            return GroupKeyResult(ready = false, networkError = false)
        }
        val appCtx = context.applicationContext
        val prefs = SecurePrefs.get(appCtx)
        val myDeviceNum = IdentityKeyManager.getMyDeviceNum(appCtx, myUserId)

        val currentMemberIds: java.util.SortedSet<Int>
        val expectedToken: String
        val myIdentity = IdentityKeyManager.ensureLocalIdentity(appCtx, myUserId)

        synchronized(groupDistLock) {
            currentMemberIds = members.map { it.userId }.filter { it > 0 }.toSortedSet()
            if (currentMemberIds.isEmpty()) {
                return GroupKeyResult(ready = false)
            }
            val prevMembersStr = prefs.getString(prefGroupMembers(groupId), null)
            val prevMemberIds = prevMembersStr
                ?.split(",")
                ?.mapNotNull { it.trim().toIntOrNull() }
                ?.toSet()
                ?: emptySet()
            val prevEpoch = prefs.getInt(prefGroupEpoch(groupId), -1)

            val removedMemberIds = if (prevMemberIds.isNotEmpty()) prevMemberIds - currentMemberIds else emptySet()
            val membersRemoved = removedMemberIds.isNotEmpty()
            val epochIncreasedWithLoss = prevEpoch != -1 &&
                membershipEpoch > prevEpoch &&
                (membersRemoved || prevMemberIds.isEmpty() || currentMemberIds.size < prevMemberIds.size)

            if (removedMemberIds.isNotEmpty()) {
                removedMemberIds.forEach { removedId ->
                    SenderKeyHelper.removeSenderState(groupId, removedId, 0)
                    val ed = prefs.edit()
                    prefs.all.keys.filter {
                        it == prefGroupPeerDist(groupId, removedId, 1) ||
                            it.startsWith("sk_dist_${groupId}_${removedId}_d")
                    }.forEach { ed.remove(it) }
                    ed.apply()
                }
            }

            val myState = if (membersRemoved || epochIncreasedWithLoss) {
                clearGroupDistributionCache(appCtx, groupId)
                SenderKeyHelper.rotateMySenderKey(groupId, myUserId, myDeviceNum)
            } else {
                SenderKeyHelper.getOrCreateMySenderKey(groupId, myUserId, myDeviceNum)
            }

            prefs.edit()
                .putString(prefGroupMembers(groupId), currentMemberIds.joinToString(","))
                .putInt(prefGroupEpoch(groupId), membershipEpoch)
                .commit()

            expectedToken = "${myState.chainId}:$membershipEpoch"
        }

        // Probe active devices for ALL members INCLUDING myUserId so sibling devices receive our SenderKey
        val queryUserIds = (currentMemberIds + myUserId).distinct()
        val probeBundles = fetchDeviceBundlesSync(
            context = appCtx,
            myUserId = myUserId,
            userIds = queryUserIds,
            excludePairs = emptySet(),
            popOpk = false
        )

        val recipientsToSend = mutableListOf<Triple<Int, Int, IdentityKeyManager.RemotePreKeyBundle?>>()
        val blockedPeers = mutableListOf<Int>()

        if (probeBundles != null) {
            val activeTargets = probeBundles.filter { !(it.userId == myUserId && it.deviceNum == myDeviceNum) }
            val activePairKeys = activeTargets.map { "${it.userId}:${it.deviceNum}" }.sorted()
            prefs.edit().putString(prefGroupMemberDevices(groupId), activePairKeys.joinToString(",")).apply()

            // Determine which target devices lack a pairwise session and need a bundle with OPK popped
            val excludePairs = activeTargets
                .filter { DoubleRatchetHelper.hasPairwiseSession(it.userId, it.deviceNum) && !forceResetPairwise && !resetPairwiseForPeers.contains(it.userId) }
                .map { "${it.userId}:${it.deviceNum}" }
                .toSet()
            val needsOpk = activeTargets.any { !excludePairs.contains("${it.userId}:${it.deviceNum}") }
            val opkBundleMap = if (needsOpk) {
                fetchDeviceBundlesSync(
                    context = appCtx,
                    myUserId = myUserId,
                    userIds = queryUserIds,
                    excludePairs = excludePairs,
                    popOpk = true
                )?.associateBy { "${it.userId}:${it.deviceNum}" }.orEmpty()
            } else {
                emptyMap()
            }

            synchronized(groupDistLock) {
                for (target in activeTargets) {
                    val existingTrust = IdentityKeyManager.getTrustedIdentity(appCtx, target.userId, target.deviceNum)
                    if (existingTrust?.trustState == TrustedIdentityEntity.STATE_KEY_CHANGED) {
                        blockedPeers.add(target.userId)
                        continue
                    }
                    val mustResetPeer = forceResetPairwise || resetPairwiseForPeers.contains(target.userId)
                    val sentToken = prefs.getString(prefGroupPeerDist(groupId, target.userId, target.deviceNum), null)
                    if (!mustResetPeer && sentToken == expectedToken) continue
                    val chosenBundle = opkBundleMap["${target.userId}:${target.deviceNum}"] ?: target
                    recipientsToSend.add(Triple(target.userId, target.deviceNum, chosenBundle))
                }
            }
        } else {
            // Fallback to legacy single-device distribution if get_device_bundles is unavailable
            synchronized(groupDistLock) {
                for (member in members) {
                    if (member.userId <= 0 || member.userId == myUserId) continue
                    val existingTrust = IdentityKeyManager.getTrustedIdentity(appCtx, member.userId, 1)
                    if (existingTrust?.trustState == TrustedIdentityEntity.STATE_KEY_CHANGED) {
                        blockedPeers.add(member.userId)
                        continue
                    }
                    val mustResetPeer = forceResetPairwise || resetPairwiseForPeers.contains(member.userId)
                    val sentToken = prefs.getString(prefGroupPeerDist(groupId, member.userId, 1), null)
                    if (!mustResetPeer && sentToken == expectedToken) continue
                    recipientsToSend.add(Triple(member.userId, 1, null))
                }
            }
        }

        if (recipientsToSend.isEmpty()) {
            return GroupKeyResult(
                ready = blockedPeers.isEmpty(),
                blockedPeers = blockedPeers.distinct(),
                networkError = false
            )
        }

        // Parallelize per-device network calls outside groupDistLock (capped concurrency)
        val semaphore = Semaphore(MAX_GROUP_DIST_PARALLELISM)
        var hadNetworkError = false
        val newBlocked = ConcurrentHashMap.newKeySet<Int>()

        runBlocking {
            recipientsToSend.map { (memberId, memberDev, remoteBundle) ->
                async(Dispatchers.IO) {
                    semaphore.withPermit {
                        val mustResetPeer = forceResetPairwise || resetPairwiseForPeers.contains(memberId)
                        val pwRes = if (mustResetPeer) {
                            resetAndEnsurePairwiseSessionSync(appCtx, myUserId, memberId, memberDev, remoteBundle)
                        } else {
                            ensurePairwiseSessionForDeviceSync(appCtx, myUserId, memberId, memberDev, remoteBundle)
                        }
                        if (pwRes.keyChanged) {
                            newBlocked.add(memberId)
                            return@withPermit
                        }
                        if (!pwRes.ready) {
                            if (pwRes.networkError) hadNetworkError = true
                            return@withPermit
                        }

                        val encryptedDist = synchronized(groupDistLock) {
                            val distJson = SenderKeyHelper.exportDistributionJson(
                                groupId = groupId,
                                myUserId = myUserId,
                                myIkSignPrivB64 = myIdentity.ikSignPrivB64,
                                myDeviceNum = myDeviceNum,
                                epoch = membershipEpoch
                            )
                            DoubleRatchetHelper.encryptMessage(
                                DoubleRatchetHelper.pairwiseSessionKey(memberId, memberDev),
                                distJson
                            )
                        } ?: return@withPermit

                        try {
                            val sendResp = ApiClient.instance.sendKeyDistribution(
                                userId = myUserId,
                                groupId = groupId,
                                recipientId = memberId,
                                recipientDeviceNum = memberDev,
                                epoch = membershipEpoch,
                                distType = DIST_TYPE_SENDER_KEY,
                                payload = encryptedDist
                            ).execute()
                            if (sendResp.isSuccessful && sendResp.body()?.status == "success") {
                                synchronized(groupDistLock) {
                                    prefs.edit()
                                        .putString(prefGroupPeerDist(groupId, memberId, memberDev), expectedToken)
                                        .commit()
                                }
                            } else {
                                hadNetworkError = true
                            }
                        } catch (e: Exception) {
                            hadNetworkError = true
                            logWarnDebug("Errore invio SenderKey dist a peer=$memberId dev=$memberDev: ${e.message}")
                        }
                    }
                }
            }.awaitAll()
        }

        val allBlocked = (blockedPeers + newBlocked).distinct()
        return GroupKeyResult(
            ready = !hadNetworkError,
            blockedPeers = allBlocked,
            networkError = hadNetworkError
        )
    }

    fun deriveZeroKnowledgeCallKeysSync(
        context: Context,
        myUserId: Int,
        peerUserId: Int,
        peerDeviceNum: Int = 1
    ): Pair<String, String>? {
        val effDev = peerDeviceNum.coerceAtLeast(1)
        val appCtx = context.applicationContext
        val myDeviceNum = IdentityKeyManager.getMyDeviceNum(appCtx, myUserId)
        if (myUserId <= 0 || peerUserId <= 0 || (myUserId == peerUserId && effDev == myDeviceNum)) return null

        val myIdentity = IdentityKeyManager.ensureLocalIdentity(appCtx, myUserId)
        val peerIdentity = IdentityKeyManager.getTrustedIdentity(appCtx, peerUserId, effDev)
            ?: fetchAndPinPeerIdentitySync(appCtx, myUserId, peerUserId, effDev)
            ?: return null

        if (peerIdentity.trustState == TrustedIdentityEntity.STATE_KEY_CHANGED) {
            logWarnDebug("Chiave chiamata bloccata (TOFU STATE_KEY_CHANGED) per peer=$peerUserId dev=$effDev")
            return null
        }

        return EcdhHelper.computeSharedAesKey(myIdentity.ikDhPrivB64, peerIdentity.ikDhPubB64)
    }

    /**
     * Decifra un payload `DR1:` pairwise gestendo canale primario, ring-buffer di 3 sessioni
     * precedenti (`pw_rx_*`), header X3DH iniziali e ordinamento server-monotonic immune a clock skew.
     */
    fun decryptPairwiseMessage(
        context: Context? = null,
        myUserId: Int,
        peerUserId: Int,
        drPayload: String,
        forcePreferIncomingHandshake: Boolean = false,
        distributionId: Long = 0L,
        messageId: Int = 0,
        peerDeviceNum: Int = 1
    ): String? {
        if (!drPayload.startsWith(DoubleRatchetHelper.DR_PREFIX)) return null
        val appCtx = context?.applicationContext
        val effDev = peerDeviceNum.coerceAtLeast(1)
        val myDeviceNum = if (appCtx != null) IdentityKeyManager.getMyDeviceNum(appCtx, myUserId) else 1
        if (myUserId <= 0 || peerUserId <= 0 || (myUserId == peerUserId && effDev == myDeviceNum)) return null

        // Fast-path: se già decifrato nel Vault locale, non toccare sessioni né OPK
        DoubleRatchetHelper.getVaultPlaintextForPayload(drPayload)?.let { return it }

        val primaryKey = DoubleRatchetHelper.pairwiseSessionKey(peerUserId, effDev)
        val payloadHash = DoubleRatchetHelper.sha256Hex(drPayload)

        synchronized(pairwiseLock) {
            DoubleRatchetHelper.getVaultPlaintextForPayload(drPayload)?.let { return it }

            DoubleRatchetHelper.decryptMessage(primaryKey, drPayload)?.let { return it }

            for (altKey in allAltSessionKeys(peerUserId, effDev)) {
                if (DoubleRatchetHelper.hasActiveSession(altKey)) {
                    DoubleRatchetHelper.decryptMessage(altKey, drPayload)?.let { return it }
                }
            }

            if (!forcePreferIncomingHandshake && isFailedX3dh(peerUserId, payloadHash)) {
                return null
            }

            val x3dhHeader = DoubleRatchetHelper.extractX3dhInitHeader(drPayload)
            if (x3dhHeader != null) {
                val parsedHeader = X3dhHelper.parseHeader(x3dhHeader)
                val headerPeerDev = parsedHeader?.sdn?.takeIf { it > 0 } ?: effDev
                val currentInitTs = DoubleRatchetHelper.getSessionInitTimestamp(primaryKey)
                val incomingInitTs = parsedHeader?.ts ?: 0L
                val existingTrust = IdentityKeyManager.getTrustedIdentity(appCtx, peerUserId, headerPeerDev)
                if (existingTrust?.trustState == TrustedIdentityEntity.STATE_KEY_CHANGED) {
                    return null
                }
                val keysMatch = existingTrust != null && parsedHeader != null &&
                    existingTrust.ikSignPubB64 == parsedHeader.ikSignA &&
                    existingTrust.ikDhPubB64 == parsedHeader.ikDhA
                val isRejectedOldKey = existingTrust != null && parsedHeader != null && !keysMatch &&
                    IdentityKeyManager.isRejectedPeerIdentity(appCtx, peerUserId, parsedHeader.ikSignA, parsedHeader.ikDhA, headerPeerDev)
                val isOlderThanResolution = existingTrust != null && parsedHeader != null &&
                    IdentityKeyManager.isOlderThanPeerResolution(appCtx, peerUserId, incomingInitTs, headerPeerDev)

                val prefs = appCtx?.let { try { SecurePrefs.get(it) } catch (_: Exception) { null } }
                val lastPeerRekeyDistId = prefs?.getLong(prefLastPeerRekeyDistId(peerUserId, headerPeerDev), 0L) ?: 0L
                val lastPeerRekeyTs = prefs?.getLong(prefLastPeerRekeyTs(peerUserId, headerPeerDev), 0L) ?: 0L
                val lastPeerX3dhMsgId = prefs?.getInt(prefLastPeerX3dhMsgId(peerUserId, headerPeerDev), 0) ?: 0

                // Prefer server-monotonic IDs (distributionId / messageId) to eliminate clock-skew failures
                val isOlderHistoricalHandshake = when {
                    forcePreferIncomingHandshake && keysMatch -> {
                        if (distributionId > 0L && lastPeerRekeyDistId > 0L) {
                            distributionId < lastPeerRekeyDistId
                        } else if (distributionId > 0L) {
                            false
                        } else {
                            incomingInitTs > 0L && lastPeerRekeyTs > 0L && incomingInitTs < lastPeerRekeyTs
                        }
                    }
                    messageId > 0 && lastPeerX3dhMsgId > 0 -> {
                        DoubleRatchetHelper.hasActiveSession(primaryKey) && messageId < lastPeerX3dhMsgId
                    }
                    else -> {
                        DoubleRatchetHelper.hasActiveSession(primaryKey) &&
                            currentInitTs > 0L && incomingInitTs > 0L && incomingInitTs < currentInitTs
                    }
                }

                if (existingTrust != null && parsedHeader != null && !keysMatch &&
                    (isRejectedOldKey || isOlderHistoricalHandshake || isOlderThanResolution)
                ) {
                    recordFailedX3dh(peerUserId, payloadHash)
                    return null
                }

                if (isOlderHistoricalHandshake) {
                    val histKey = "pw_hist_${peerUserId}_d${headerPeerDev}_${payloadHash.take(12)}"
                    val acceptedHist = X3dhHelper.acceptSession(
                        myUserId = myUserId,
                        peerUserId = peerUserId,
                        x3dhInitHeaderJson = x3dhHeader,
                        sessionAliasKey = histKey,
                        context = appCtx,
                        allowIdentityUpdate = false,
                        consumeOpkImmediately = false,
                        myDeviceNum = myDeviceNum,
                        peerDeviceNum = headerPeerDev
                    )
                    if (acceptedHist != null) {
                        val decrypted = DoubleRatchetHelper.decryptMessage(histKey, drPayload)
                        DoubleRatchetHelper.resetSessionKeepVault(histKey)
                        if (decrypted != null) {
                            if (parsedHeader != null) {
                                X3dhHelper.finalizeAcceptedOpk(myUserId, peerUserId, parsedHeader, appCtx, headerPeerDev)
                            }
                            return decrypted
                        }
                    }
                    if (IdentityKeyManager.isIdentityAllowedForSend(appCtx, peerUserId, headerPeerDev)) {
                        recordFailedX3dh(peerUserId, payloadHash)
                    }
                    return null
                }

                val prevPrimaryJson = DoubleRatchetHelper.exportSessionJson(primaryKey)
                val prevAlts = allAltSessionKeys(peerUserId, headerPeerDev).map { it to DoubleRatchetHelper.exportSessionJson(it) }
                pushAltSessionLocked(peerUserId, prevPrimaryJson, headerPeerDev)
                DoubleRatchetHelper.resetSessionKeepVault(primaryKey)

                val acceptedAlias = X3dhHelper.acceptSession(
                    myUserId = myUserId,
                    peerUserId = peerUserId,
                    x3dhInitHeaderJson = x3dhHeader,
                    sessionAliasKey = primaryKey,
                    context = appCtx,
                    consumeOpkImmediately = false,
                    myDeviceNum = myDeviceNum,
                    peerDeviceNum = headerPeerDev
                )
                if (acceptedAlias != null) {
                    val decrypted = DoubleRatchetHelper.decryptMessage(primaryKey, drPayload)
                    if (decrypted != null) {
                        if (parsedHeader != null) {
                            X3dhHelper.finalizeAcceptedOpk(myUserId, peerUserId, parsedHeader, appCtx, headerPeerDev)
                            if (prefs != null) {
                                val ed = prefs.edit()
                                if (forcePreferIncomingHandshake) {
                                    if (distributionId > 0L) {
                                        ed.putLong(prefLastPeerRekeyDistId(peerUserId, headerPeerDev), maxOf(lastPeerRekeyDistId, distributionId))
                                    } else if (incomingInitTs > 0L) {
                                        ed.putLong(prefLastPeerRekeyTs(peerUserId, headerPeerDev), maxOf(lastPeerRekeyTs, incomingInitTs))
                                    }
                                }
                                if (messageId > 0) {
                                    ed.putInt(prefLastPeerX3dhMsgId(peerUserId, headerPeerDev), maxOf(lastPeerX3dhMsgId, messageId))
                                }
                                ed.apply()
                            }
                            if (appCtx != null) {
                                clearRecoveryBackoffForPeer(appCtx, peerUserId)
                            }
                        }
                        return decrypted
                    }
                }

                // Restore prior sessions if handshake did not decrypt (OPK preserved!)
                DoubleRatchetHelper.importSessionJson(primaryKey, prevPrimaryJson)
                for ((altKey, json) in prevAlts) {
                    DoubleRatchetHelper.importSessionJson(altKey, json)
                }
                val postTrust = IdentityKeyManager.getTrustedIdentity(appCtx, peerUserId, headerPeerDev)
                if (postTrust?.trustState == TrustedIdentityEntity.STATE_KEY_CHANGED) {
                    if (appCtx != null) notifyIdentityKeyChanged(appCtx, peerUserId)
                } else if (!forcePreferIncomingHandshake) {
                    recordFailedX3dh(peerUserId, payloadHash)
                }
            }

            return null
        }
    }

    private fun extractDeviceItemsFromPayload(payload: IdentityKeysPayload?, userId: Int? = null): List<PeerIdentityKeyData> {
        if (payload == null) return emptyList()
        val fromMap = if (userId != null) {
            payload.devicesByUser[userId.toString()].orEmpty()
        } else {
            payload.devicesByUser.values.flatten()
        }
        val base = if (fromMap.isNotEmpty()) {
            fromMap
        } else if (userId != null) {
            payload.keys.filter { it.userId == userId }
        } else {
            payload.keys
        }
        // Sort primary devices first so CC-DEV-CERT-v1 verification sees the pinned primary before secondary devices
        return base.sortedWith(compareBy<PeerIdentityKeyData> { it.userId }.thenBy { it.deviceNum.coerceAtLeast(1) })
    }

    fun fetchAndPinPeerIdentitySync(
        context: Context,
        myUserId: Int,
        peerUserId: Int,
        peerDeviceNum: Int = 1
    ): TrustedIdentityEntity? {
        if (myUserId <= 0 || peerUserId <= 0) return null
        val effDev = peerDeviceNum.coerceAtLeast(1)
        val appCtx = context.applicationContext
        return try {
            if (isIdentityKeysEndpointAvailable()) {
                try {
                    val idResp = ApiClient.instance.getIdentityKeys(
                        userId = myUserId,
                        targetUserIdsJson = gson.toJson(listOf(peerUserId))
                    ).execute()
                    val idBody = idResp.body()
                    if (idResp.isSuccessful && idBody?.status == "success") {
                        val allForPeer = extractDeviceItemsFromPayload(idBody.data, peerUserId)
                        var targetEntity: TrustedIdentityEntity? = null
                        for (item in allForPeer) {
                            val dNum = item.deviceNum.coerceAtLeast(1)
                            if (item.identitySignKey.isBlank() || item.identityDhKey.isBlank() || item.identityDhSig.isBlank()) continue
                            val sigOk = IdentityKeyManager.verifyIkDhSignature(
                                userId = peerUserId,
                                ikSignPubB64 = item.identitySignKey,
                                ikDhPubB64 = item.identityDhKey,
                                ikDhSigV1B64 = item.identityDhSig,
                                ikDhSigV2B64 = item.identityDhSigV2
                            )
                            if (!sigOk) continue
                            val tofu = IdentityKeyManager.evaluateOrPinIdentity(
                                context = appCtx,
                                peerUserId = peerUserId,
                                ikSignPubB64 = item.identitySignKey,
                                ikDhPubB64 = item.identityDhKey,
                                deviceNum = dNum,
                                authByDeviceNum = item.authByDeviceNum,
                                authCertSig = item.authCertSig,
                                authCertTs = item.authCertTs,
                                platform = item.platform,
                                isPrimary = item.isPrimary ?: (dNum == 1)
                            )
                            if (dNum == effDev) targetEntity = tofu.entity
                        }
                        if (targetEntity != null) return targetEntity
                    } else if (idBody?.message?.contains("non valida", ignoreCase = true) == true) {
                        markIdentityKeysEndpointUnsupported()
                    }
                } catch (_: Exception) {
                }
            }

            if (effDev > 1 || peerUserId == myUserId) {
                val (bundle, _) = fetchRemoteBundleSync(myUserId, peerUserId, effDev)
                if (bundle != null && IdentityKeyManager.verifyRemoteBundle(bundle)) {
                    return IdentityKeyManager.evaluateOrPinIdentity(
                        context = appCtx,
                        peerUserId = peerUserId,
                        ikSignPubB64 = bundle.ikSignPubB64,
                        ikDhPubB64 = bundle.ikDhPubB64,
                        deviceNum = effDev,
                        authByDeviceNum = bundle.authByDeviceNum,
                        authCertSig = bundle.authCertSig,
                        authCertTs = bundle.authCertTs,
                        platform = bundle.platform,
                        isPrimary = bundle.isPrimary ?: (effDev == 1)
                    ).entity
                }
                return null
            }

            val resp = ApiClient.instance.getPrekeyBundle(
                userId = myUserId,
                targetUserId = peerUserId
            ).execute()
            val data = if (resp.isSuccessful && resp.body()?.status == "success") resp.body()?.data else null
            if (data == null) return null

            val remoteBundle = toRemoteBundle(data)
            if (!IdentityKeyManager.verifyRemoteBundle(remoteBundle)) return null

            val tofu = IdentityKeyManager.evaluateOrPinIdentity(
                context = appCtx,
                peerUserId = peerUserId,
                ikSignPubB64 = remoteBundle.ikSignPubB64,
                ikDhPubB64 = remoteBundle.ikDhPubB64,
                deviceNum = remoteBundle.deviceNum,
                authByDeviceNum = remoteBundle.authByDeviceNum,
                authCertSig = remoteBundle.authCertSig,
                authCertTs = remoteBundle.authCertTs,
                platform = remoteBundle.platform,
                isPrimary = remoteBundle.isPrimary ?: (remoteBundle.deviceNum == 1)
            )
            tofu.entity
        } catch (e: Exception) {
            logWarnDebug("Errore fetchAndPinPeerIdentitySync per peer=$peerUserId dev=$effDev: ${e.message}")
            null
        }
    }

    private fun uploadBundleSync(
        appCtx: Context,
        userId: Int,
        bundle: IdentityKeyManager.LocalKeyBundleUpload
    ): Boolean {
        if (isInMemoryPrefsFallback()) {
            logErrDebug("Upload KeyBundle bloccato: SecurePrefs in fallback RAM-only.")
            return false
        }
        return try {
            val uploadResp = ApiClient.instance.uploadKeyBundle(
                userId = userId,
                identitySignKey = bundle.ikSignPubB64,
                identityDhKey = bundle.ikDhPubB64,
                identityDhSig = bundle.ikDhSigB64,
                identityDhSigV2 = bundle.ikDhSigV2B64,
                spkId = bundle.spkId,
                spkPub = bundle.spkPubB64,
                spkSig = bundle.spkSigB64,
                spkCreatedAt = bundle.spkCreatedAt,
                opksJson = bundle.opksJson
            ).execute()

            val ok = uploadResp.isSuccessful && uploadResp.body()?.status == "success"
            if (ok) {
                setServerIdentityMismatch(appCtx, userId, false)
                IdentityKeyManager.markPendingOpkBatchUploaded(
                    userId = userId,
                    uploadedOpkIds = bundle.oneTimePreKeys.map { it.opkId },
                    context = appCtx
                )
                SecurePrefs.get(appCtx).edit()
                    .putBoolean(prefUploadedBundle(userId), true)
                    .putInt(prefUploadedSpkId(userId), bundle.spkId)
                    .putString(prefUploadedIkSign(userId), bundle.ikSignPubB64)
                    .commit()
            }
            ok
        } catch (e: Exception) {
            logWarnDebug("Errore uploadKeyBundle: ${e.message}")
            false
        }
    }

    /**
     * Verifica integrità locale e coerenza col bundle pubblicato sul server:
     * - Non carica MAI chiavi effimere se SecurePrefs è in fallback RAM-only.
     * - Anche se `wasRepaired == true`, controlla il server prima di sovrascrivere un'identità diversa valida.
     * - Per il refill OPK usa un batch pendente limitato a max 50 chiavi, verificando sempre l'esito HTTP.
     */
    fun verifyAndSyncLocalBundleWithServerSync(
        context: Context,
        userId: Int,
        forceRotate: Boolean = false,
        allowOverwriteDifferentServerIdentity: Boolean = false
    ): BundleSyncStatus {
        if (userId <= 0) return BundleSyncStatus.NETWORK_ERROR
        if (isInMemoryPrefsFallback()) return BundleSyncStatus.IN_MEMORY_FALLBACK_BLOCKED
        val appCtx = context.applicationContext

        synchronized(bundleSyncLock) {
            IdentityKeyManager.init(appCtx)
            X3dhHelper.init(appCtx)

            val (bundle, wasRepaired) = IdentityKeyManager.verifyAndRepairLocalBundle(
                context = appCtx,
                userId = userId,
                forceRotate = forceRotate
            )
            if (wasRepaired) {
                failedX3dhByPeer.clear()
            }

            val prefs = SecurePrefs.get(appCtx)
            val bundleAlreadyUploaded = prefs.getBoolean(prefUploadedBundle(userId), false)
            val uploadedSpkId = prefs.getInt(prefUploadedSpkId(userId), -1)
            val uploadedIkSign = prefs.getString(prefUploadedIkSign(userId), null)

            // Always check server identity for MY deviceNum before overwriting unless caller explicitly forced overwrite
            val myDeviceNum = IdentityKeyManager.getMyDeviceNum(appCtx, userId)
            if (!allowOverwriteDifferentServerIdentity && isIdentityKeysEndpointAvailable()) {
                try {
                    val idResp = ApiClient.instance.getIdentityKeys(
                        userId = userId,
                        targetUserIdsJson = gson.toJson(listOf(userId))
                    ).execute()
                    val body = idResp.body()
                    if (idResp.isSuccessful && body?.status == "success") {
                        val myDevices = extractDeviceItemsFromPayload(body.data, userId)
                        val mine = myDevices.firstOrNull { it.deviceNum.coerceAtLeast(1) == myDeviceNum }
                        val serverMissingOrCorrupt = mine == null ||
                            mine.identitySignKey.isBlank() ||
                            mine.identityDhKey.isBlank() ||
                            mine.identityDhSig.isBlank() ||
                            !IdentityKeyManager.verifyIkDhSignature(
                                userId = userId,
                                ikSignPubB64 = mine.identitySignKey,
                                ikDhPubB64 = mine.identityDhKey,
                                ikDhSigV1B64 = mine.identityDhSig,
                                ikDhSigV2B64 = mine.identityDhSigV2
                            )
                        if (serverMissingOrCorrupt) {
                            logWarnDebug("Bundle server mancante o corrotto per userId=$userId dev=$myDeviceNum: ricarico bundle locale.")
                            return if (uploadBundleSync(appCtx, userId, bundle)) {
                                BundleSyncStatus.UPLOADED
                            } else {
                                BundleSyncStatus.NETWORK_ERROR
                            }
                        }
                        if (mine!!.identitySignKey != bundle.ikSignPubB64 || mine.identityDhKey != bundle.ikDhPubB64) {
                            setServerIdentityMismatch(appCtx, userId, true)
                            logWarnDebug("Disallineamento identità tra dispositivo locale dev=$myDeviceNum e server per userId=$userId.")
                            return BundleSyncStatus.SERVER_MISMATCH
                        }
                        setServerIdentityMismatch(appCtx, userId, false)
                    } else if (body?.message?.contains("non valida", ignoreCase = true) == true) {
                        markIdentityKeysEndpointUnsupported()
                    }
                } catch (e: Exception) {
                    logWarnDebug("Verifica bundle sul server non riuscita: ${e.message}")
                    return BundleSyncStatus.NETWORK_ERROR
                }
            }

            val needsFullUpload = forceRotate ||
                allowOverwriteDifferentServerIdentity ||
                !bundleAlreadyUploaded ||
                uploadedSpkId != bundle.spkId ||
                uploadedIkSign != bundle.ikSignPubB64 ||
                wasRepaired

            if (needsFullUpload) {
                return if (uploadBundleSync(appCtx, userId, bundle)) {
                    BundleSyncStatus.UPLOADED
                } else {
                    BundleSyncStatus.NETWORK_ERROR
                }
            }

            // Verifica pool OPK sul server usando un batch pendente limitato (zero crescita infinita)
            return try {
                val countResp = ApiClient.instance.getPrekeyCount(userId = userId).execute()
                if (countResp.isSuccessful && countResp.body()?.status == "success") {
                    val serverCount = countResp.body()?.data?.count ?: 0
                    if (serverCount == 0) {
                        val opksToUpload = if (bundle.oneTimePreKeys.isNotEmpty()) {
                            bundle.oneTimePreKeys.takeLast(IdentityKeyManager.DEFAULT_OPK_BATCH_SIZE)
                        } else {
                            IdentityKeyManager.getOrCreatePendingOpkBatch(
                                userId = userId,
                                serverCount = 0,
                                targetCount = IdentityKeyManager.DEFAULT_OPK_BATCH_SIZE,
                                minThreshold = IdentityKeyManager.LOW_OPK_THRESHOLD,
                                context = appCtx
                            )
                        }
                        val uploadObj = bundle.copy(
                            oneTimePreKeys = opksToUpload,
                            opksJson = IdentityKeyManager.toOpksUploadJson(opksToUpload)
                        )
                        return if (uploadBundleSync(appCtx, userId, uploadObj)) {
                            BundleSyncStatus.UPLOADED
                        } else {
                            BundleSyncStatus.NETWORK_ERROR
                        }
                    }
                    if (serverCount < IdentityKeyManager.LOW_OPK_THRESHOLD) {
                        val pendingOpks = IdentityKeyManager.getOrCreatePendingOpkBatch(
                            userId = userId,
                            serverCount = serverCount,
                            targetCount = IdentityKeyManager.DEFAULT_OPK_BATCH_SIZE,
                            minThreshold = IdentityKeyManager.LOW_OPK_THRESHOLD,
                            context = appCtx
                        )
                        if (pendingOpks.isNotEmpty()) {
                            val upResp = ApiClient.instance.uploadPrekeys(
                                userId = userId,
                                opksJson = IdentityKeyManager.toOpksUploadJson(pendingOpks)
                            ).execute()
                            if (upResp.isSuccessful && upResp.body()?.status == "success") {
                                IdentityKeyManager.markPendingOpkBatchUploaded(
                                    userId = userId,
                                    uploadedOpkIds = pendingOpks.map { it.opkId },
                                    context = appCtx
                                )
                            } else {
                                return BundleSyncStatus.NETWORK_ERROR
                            }
                        }
                    }
                    BundleSyncStatus.OK
                } else {
                    BundleSyncStatus.NETWORK_ERROR
                }
            } catch (e: Exception) {
                logWarnDebug("Errore verifica conteggio OPK: ${e.message}")
                BundleSyncStatus.NETWORK_ERROR
            }
        }
    }

    /**
     * Forza l'allineamento del server usando le chiavi valide di questo dispositivo,
     * notifica i contatti (`identity_changed`) e pulisce le cache di recovery.
     */
    fun forceUploadLocalBundleAndBroadcastSync(
        context: Context,
        userId: Int
    ): Boolean {
        if (userId <= 0 || isInMemoryPrefsFallback()) return false
        val appCtx = context.applicationContext
        val status = verifyAndSyncLocalBundleWithServerSync(
            context = appCtx,
            userId = userId,
            forceRotate = true,
            allowOverwriteDifferentServerIdentity = true
        )
        if (status == BundleSyncStatus.UPLOADED || status == BundleSyncStatus.OK) {
            SecurePrefs.get(appCtx).edit().putBoolean(prefPendingIdBroadcast(userId), true).commit()
            val bundle = IdentityKeyManager.ensureLocalBundle(appCtx, userId)
            broadcastIdentityChangeAsync(appCtx, userId, bundle)
            return true
        }
        return false
    }

    fun ensureLocalBundleUploadedSync(
        context: Context,
        userId: Int,
        forceRotate: Boolean = false
    ): Boolean {
        val status = verifyAndSyncLocalBundleWithServerSync(
            context = context,
            userId = userId,
            forceRotate = forceRotate,
            allowOverwriteDifferentServerIdentity = false
        )
        return status == BundleSyncStatus.OK || status == BundleSyncStatus.UPLOADED
    }

    /**
     * Ruota manualmente il Signed PreKey (+ pool OPK), opzionalmente rigenerando anche le Identity Key.
     */
    fun rotateLocalPreKeysSync(
        context: Context,
        userId: Int,
        resetIdentity: Boolean = false
    ): Boolean {
        if (userId <= 0 || isInMemoryPrefsFallback()) return false
        val appCtx = context.applicationContext
        IdentityKeyManager.init(appCtx)
        X3dhHelper.init(appCtx)
        SenderKeyHelper.init(appCtx)

        if (resetIdentity) {
            DoubleRatchetHelper.clearAllSessionsKeepVault()
            SenderKeyHelper.clearAllStatesKeepVault()
            IdentityKeyManager.clearUserKeys(appCtx, userId, purgeArchives = true)
            val prefs = SecurePrefs.get(appCtx)
            val editor = prefs.edit()
            editor.remove(prefUploadedBundle(userId))
                .remove(prefUploadedSpkId(userId))
                .remove(prefUploadedIkSign(userId))
                .remove(prefLastDistId(userId))
            prefs.all.keys.filter {
                it.startsWith("sk_dist_") ||
                    it.startsWith("sk_members_") ||
                    it.startsWith("sk_epoch_") ||
                    it.startsWith("e2ee_last_healed_") ||
                    it.startsWith("e2ee_peer_rekey_") ||
                    it.startsWith("e2ee_peer_x3dh_mid_") ||
                    it.startsWith("e2ee_rec_")
            }.forEach { editor.remove(it) }
            editor.commit()
            clearAllRuntimeCaches()
        } else {
            failedX3dhByPeer.clear()
        }

        val bundle = IdentityKeyManager.ensureLocalBundle(appCtx, userId, forceRotate = true)
        val ok = uploadBundleSync(appCtx, userId, bundle)
        if (ok && resetIdentity) {
            SecurePrefs.get(appCtx).edit().putBoolean(prefPendingIdBroadcast(userId), true).commit()
            broadcastIdentityChangeAsync(appCtx, userId, bundle)
        }
        return ok
    }

    private fun handleIdentityChangedNotice(
        appCtx: Context,
        senderId: Int,
        payloadJson: String,
        distributionId: Long = 0L,
        senderDeviceNum: Int = 1
    ): Boolean {
        val effDev = senderDeviceNum.coerceAtLeast(1)
        if (senderId <= 0 || payloadJson.isBlank()) return false
        val notice = try {
            gson.fromJson(payloadJson, IdentityChangedNotice::class.java)
        } catch (_: Exception) {
            null
        } ?: return false

        if (notice.userId != senderId || notice.ikSignPubB64.isBlank() || notice.ikDhPubB64.isBlank() || notice.ikDhSigB64.isBlank()) {
            return false
        }
        val sigOk = IdentityKeyManager.verifyIkDhSignature(
            userId = senderId,
            ikSignPubB64 = notice.ikSignPubB64,
            ikDhPubB64 = notice.ikDhPubB64,
            ikDhSigV1B64 = notice.ikDhSigB64,
            ikDhSigV2B64 = notice.ikDhSigV2B64
        )
        if (!sigOk) return false

        val prefs = SecurePrefs.get(appCtx)
        val lastDistId = prefs.getLong(prefLastIdNoticeDistId(senderId, effDev), 0L)
        if (distributionId > 0L && distributionId <= lastDistId) {
            return false
        }
        if (IdentityKeyManager.isRejectedPeerIdentity(appCtx, senderId, notice.ikSignPubB64, notice.ikDhPubB64, effDev)) {
            return false
        }
        if (notice.timestamp > 0L && IdentityKeyManager.isOlderThanPeerResolution(appCtx, senderId, notice.timestamp, effDev)) {
            return false
        }

        val tofu = IdentityKeyManager.evaluateOrPinIdentity(
            context = appCtx,
            peerUserId = senderId,
            ikSignPubB64 = notice.ikSignPubB64,
            ikDhPubB64 = notice.ikDhPubB64,
            deviceNum = effDev
        )
        if (distributionId > 0L) {
            prefs.edit().putLong(prefLastIdNoticeDistId(senderId, effDev), distributionId).apply()
        }
        lastPeerIdentityPollMs[senderId] = System.currentTimeMillis()
        if (tofu.keyChanged) {
            synchronized(pairwiseLock) {
                DoubleRatchetHelper.resetSessionKeepVault(DoubleRatchetHelper.pairwiseSessionKey(senderId, effDev))
            }
            notifyIdentityKeyChanged(appCtx, senderId)
            logWarnDebug("Ricevuto avviso cambio identità TOFU fail-closed per peer=$senderId dev=$effDev")
            return true
        }
        return false
    }

    private fun notifyIdentityKeyChanged(appCtx: Context, peerUserId: Int) {
        try {
            val intent = Intent(ACTION_IDENTITY_KEY_CHANGED).apply {
                putExtra(EXTRA_PEER_USER_ID, peerUserId)
            }
            LocalBroadcastManager.getInstance(appCtx).sendBroadcast(intent)
        } catch (_: Exception) {
        }
    }

    private fun retryPendingIdentityBroadcastIfNeeded(appCtx: Context, userId: Int) {
        val pending = try {
            SecurePrefs.get(appCtx).getBoolean(prefPendingIdBroadcast(userId), false)
        } catch (_: Exception) {
            false
        }
        if (!pending) return
        val bundle = IdentityKeyManager.ensureLocalBundle(appCtx, userId)
        broadcastIdentityChangeAsync(appCtx, userId, bundle)
    }

    private fun broadcastIdentityChangeAsync(
        appCtx: Context,
        myUserId: Int,
        bundle: IdentityKeyManager.LocalKeyBundleUpload
    ) {
        if (myUserId <= 0) return
        val noticeJson = gson.toJson(
            IdentityChangedNotice(
                userId = myUserId,
                ikSignPubB64 = bundle.ikSignPubB64,
                ikDhPubB64 = bundle.ikDhPubB64,
                ikDhSigB64 = bundle.ikDhSigB64,
                ikDhSigV2B64 = bundle.ikDhSigV2B64
            )
        )
        scope.launch {
            var allSent = true
            try {
                val myDevNum = IdentityKeyManager.getMyDeviceNum(appCtx, myUserId)
                val groupsResp = ApiClient.instance.getUserGroups(userId = myUserId).execute()
                if (!groupsResp.isSuccessful || groupsResp.body()?.status != "success") return@launch
                val groups = groupsResp.body()?.data.orEmpty()
                val peerFirstGroup = LinkedHashMap<Int, Pair<Int, Int>>() // uid -> (groupId, epoch)
                for (grp in groups) {
                    val memResp = ApiClient.instance.getGroupMembers(groupId = grp.id).execute()
                    if (!memResp.isSuccessful) {
                        allSent = false
                        continue
                    }
                    val members = memResp.body()?.data.orEmpty()
                    for (m in members) {
                        if (m.userId > 0 && !peerFirstGroup.containsKey(m.userId)) {
                            peerFirstGroup[m.userId] = grp.id to grp.membershipEpoch
                        }
                    }
                }
                if (!peerFirstGroup.containsKey(myUserId)) {
                    val fallbackGrp = groups.firstOrNull()
                    peerFirstGroup[myUserId] = (fallbackGrp?.id ?: 0) to (fallbackGrp?.membershipEpoch ?: 1)
                }

                // Resolve all active devices for every peer + self so secondary and sibling devices receive identity_changed
                val targetDevicesByUser = HashMap<Int, List<Int>>()
                if (isIdentityKeysEndpointAvailable() && peerFirstGroup.isNotEmpty()) {
                    try {
                        val idResp = ApiClient.instance.getIdentityKeys(
                            userId = myUserId,
                            targetUserIdsJson = gson.toJson(peerFirstGroup.keys.toList())
                        ).execute()
                        if (idResp.isSuccessful && idResp.body()?.status == "success") {
                            for (item in extractDeviceItemsFromPayload(idResp.body()?.data, null)) {
                                if (item.userId <= 0) continue
                                val dNum = item.deviceNum.coerceAtLeast(1)
                                if (item.userId == myUserId && dNum == myDevNum) continue
                                targetDevicesByUser[item.userId] =
                                    (targetDevicesByUser[item.userId].orEmpty() + dNum).distinct()
                            }
                        }
                    } catch (_: Exception) {
                    }
                }

                for ((targetUid, grpMeta) in peerFirstGroup) {
                    val devNums = targetDevicesByUser[targetUid]?.takeIf { it.isNotEmpty() }
                        ?: if (targetUid == myUserId) emptyList() else listOf(1)
                    for (dNum in devNums) {
                        if (targetUid == myUserId && dNum == myDevNum) continue
                        try {
                            val r = ApiClient.instance.sendKeyDistribution(
                                userId = myUserId,
                                groupId = if (targetUid == myUserId) 0 else grpMeta.first,
                                recipientId = targetUid,
                                recipientDeviceNum = dNum,
                                epoch = grpMeta.second,
                                distType = DIST_TYPE_IDENTITY_CHANGED,
                                payload = noticeJson
                            ).execute()
                            if (!r.isSuccessful || r.body()?.status != "success") allSent = false
                        } catch (_: Exception) {
                            allSent = false
                        }
                    }
                }
                if (allSent) {
                    SecurePrefs.get(appCtx).edit().remove(prefPendingIdBroadcast(myUserId)).apply()
                }
            } catch (e: Exception) {
                logWarnDebug("Errore broadcast cambio identità: ${e.message}")
            }
        }
    }

    /**
     * Verifica periodicamente sul server se le Identity Key di [peerIds] sono cambiate.
     * In caso di cambio, [IdentityKeyManager.evaluateOrPinIdentity] imposta subito STATE_KEY_CHANGED.
     */
    fun syncPeerIdentityKeysSync(
        context: Context,
        myUserId: Int,
        peerIds: List<Int>,
        minIntervalMs: Long = 60_000L,
        includeKeyChanged: Boolean = false
    ): Boolean {
        if (myUserId <= 0 || peerIds.isEmpty()) return false
        val appCtx = context.applicationContext
        IdentityKeyManager.init(appCtx)

        val now = System.currentTimeMillis()
        val endpointAvailable = isIdentityKeysEndpointAvailable(now)
        val effectiveInterval = if (endpointAvailable || minIntervalMs == 0L) {
            minIntervalMs
        } else {
            maxOf(minIntervalMs, 60_000L)
        }

        val duePeers = peerIds
            .asSequence()
            .filter { it > 0 && it != myUserId }
            .distinct()
            .filter { pid ->
                val trust = IdentityKeyManager.getTrustedIdentity(appCtx, pid)
                if (!includeKeyChanged && trust?.trustState == TrustedIdentityEntity.STATE_KEY_CHANGED) {
                    false
                } else {
                    val last = lastPeerIdentityPollMs[pid] ?: 0L
                    (now - last) >= effectiveInterval
                }
            }
            .toList()

        if (duePeers.isEmpty()) return false

        var anyKeyChanged = false
        if (endpointAvailable) {
            try {
                val resp = ApiClient.instance.getIdentityKeys(
                    userId = myUserId,
                    targetUserIdsJson = gson.toJson(duePeers)
                ).execute()
                val body = resp.body()
                if (resp.isSuccessful && body?.status == "success") {
                    val list = extractDeviceItemsFromPayload(body.data, null)
                    val ts = System.currentTimeMillis()
                    duePeers.forEach { lastPeerIdentityPollMs[it] = ts }
                    for (item in list) {
                        val dNum = item.deviceNum.coerceAtLeast(1)
                        if (item.userId <= 0 || item.identitySignKey.isBlank() || item.identityDhKey.isBlank() || item.identityDhSig.isBlank()) continue
                        val sigOk = IdentityKeyManager.verifyIkDhSignature(
                            userId = item.userId,
                            ikSignPubB64 = item.identitySignKey,
                            ikDhPubB64 = item.identityDhKey,
                            ikDhSigV1B64 = item.identityDhSig,
                            ikDhSigV2B64 = item.identityDhSigV2
                        )
                        if (!sigOk) continue
                        val tofu = IdentityKeyManager.evaluateOrPinIdentity(
                            context = appCtx,
                            peerUserId = item.userId,
                            ikSignPubB64 = item.identitySignKey,
                            ikDhPubB64 = item.identityDhKey,
                            deviceNum = dNum,
                            authByDeviceNum = item.authByDeviceNum,
                            authCertSig = item.authCertSig,
                            authCertTs = item.authCertTs,
                            platform = item.platform,
                            isPrimary = item.isPrimary ?: (dNum == 1)
                        )
                        if (tofu.keyChanged) {
                            anyKeyChanged = true
                            synchronized(pairwiseLock) {
                                DoubleRatchetHelper.resetSessionKeepVault(DoubleRatchetHelper.pairwiseSessionKey(item.userId, dNum))
                            }
                            notifyIdentityKeyChanged(appCtx, item.userId)
                        }
                    }
                    return anyKeyChanged
                } else if (body?.message?.contains("non valida", ignoreCase = true) == true) {
                    markIdentityKeysEndpointUnsupported(now)
                }
            } catch (e: Exception) {
                logWarnDebug("Errore syncPeerIdentityKeysSync: ${e.message}")
            }
        }

        val ts = System.currentTimeMillis()
        for (pid in duePeers) {
            lastPeerIdentityPollMs[pid] = ts
            if (minIntervalMs == 0L || IdentityKeyManager.getTrustedIdentity(appCtx, pid) == null) {
                val updated = fetchAndPinPeerIdentitySync(appCtx, myUserId, pid)
                if (updated?.trustState == TrustedIdentityEntity.STATE_KEY_CHANGED) {
                    anyKeyChanged = true
                    notifyIdentityKeyChanged(appCtx, pid)
                }
            }
        }
        return anyKeyChanged
    }

    fun clearRecoveryStateForPeer(context: Context, peerUserId: Int, groupId: Int = 0, peerDeviceNum: Int = 1) {
        if (peerUserId <= 0) return
        val effDev = peerDeviceNum.coerceAtLeast(1)
        val appCtx = context.applicationContext
        val prefs = SecurePrefs.get(appCtx)
        val editor = prefs.edit()
        val allKeys = prefs.all.keys.toList()
        val exactHealedRegex = Regex("_${peerUserId}$")
        val devScopedRegex = Regex("_${peerUserId}(?:_d\\d+)?$")
        for (key in allKeys) {
            if (key.startsWith("e2ee_last_healed_") && exactHealedRegex.containsMatchIn(key)) {
                editor.remove(key)
            }
            if (key.startsWith("sk_dist_") && devScopedRegex.containsMatchIn(key)) {
                editor.remove(key)
            }
            if (key.startsWith("e2ee_rec_bo_") && devScopedRegex.containsMatchIn(key)) {
                editor.remove(key)
            }
            if (key.startsWith("e2ee_rec_dist_") && devScopedRegex.containsMatchIn(key)) {
                editor.remove(key)
            }
        }
        if (groupId > 0) {
            editor.remove(prefGroupPeerDist(groupId, peerUserId, effDev))
            editor.remove(prefLastHealedMsgId(groupId, peerUserId))
            editor.remove(prefLastHealedAtMs(groupId, peerUserId))
            lastChatRealignMs.remove(groupId)
        }
        editor.remove(prefLastPeerRekeyTs(peerUserId, effDev))
        editor.remove(prefLastPeerRekeyDistId(peerUserId, effDev))
        editor.remove(prefLastPeerX3dhMsgId(peerUserId, effDev))
        editor.commit()

        recoveryCooldowns.keys.removeIf { it.endsWith(":$peerUserId") || it.contains(":$peerUserId:") }
        lastRekeySentMs.remove(peerUserId)
        lastPeerIdentityPollMs.remove(peerUserId)
        clearFailedX3dhForPeer(peerUserId)
    }

    /**
     * Dopo che l'utente accetta o verifica un cambio identità TOFU, pulisce sessioni obsolete
     * (incluso il ring-buffer `pw_rx_*`) e stati di recovery verso [peerUserId] preservando il Vault.
     */
    fun onPeerIdentityChangeResolvedSync(
        context: Context,
        myUserId: Int,
        peerUserId: Int,
        groupId: Int = 0,
        peerDeviceNum: Int = 1
    ) {
        if (myUserId <= 0 || peerUserId <= 0) return
        val effDev = peerDeviceNum.coerceAtLeast(1)
        val appCtx = context.applicationContext
        val primaryKey = DoubleRatchetHelper.pairwiseSessionKey(peerUserId, effDev)
        clearRecoveryStateForPeer(appCtx, peerUserId, groupId, effDev)
        synchronized(pairwiseLock) {
            DoubleRatchetHelper.resetSessionKeepVault(primaryKey)
            allAltSessionKeys(peerUserId, effDev).forEach { DoubleRatchetHelper.resetSessionKeepVault(it) }
        }
    }

    /**
     * Riallineamento completo multi-step (mai dual-reset simultaneo e reset pairwise solo per sender falliti nei gruppi).
     */
    fun realignChatKeysSync(
        context: Context,
        myUserId: Int,
        groupId: Int,
        isPrivateChat: Boolean,
        peerId: Int,
        members: List<GroupMember>,
        membershipEpoch: Int,
        messages: List<Message> = emptyList(),
        failedMessageIds: Set<Int> = emptySet(),
        forceRenegotiate: Boolean = false,
        onStep: ((RealignStep) -> Unit)? = null
    ): ChatRealignResult {
        if (myUserId <= 0 || groupId <= 0) {
            return ChatRealignResult(status = RealignStatus.NETWORK_ERROR)
        }
        val appCtx = context.applicationContext
        val now = System.currentTimeMillis()
        if (!forceRenegotiate) {
            val prevRun = lastChatRealignMs[groupId] ?: 0L
            if (prevRun > 0L && (now - prevRun) < REALIGN_COOLDOWN_MS && failedMessageIds.isEmpty()) {
                return ChatRealignResult(status = RealignStatus.ALIGNED)
            }
        }
        if (!realigningGroups.add(groupId)) {
            return ChatRealignResult(status = RealignStatus.NETWORK_ERROR)
        }

        val repairedSteps = mutableListOf<String>()
        var shouldRecordCooldown = true
        try {
            IdentityKeyManager.init(appCtx)
            X3dhHelper.init(appCtx)
            SenderKeyHelper.init(appCtx)
            if (forceRenegotiate || failedMessageIds.isNotEmpty()) {
                if (isPrivateChat && peerId > 0) {
                    clearFailedX3dhForPeer(peerId)
                } else {
                    messages.filter { failedMessageIds.contains(it.id) && it.userId > 0 }
                        .map { it.userId }
                        .distinct()
                        .forEach { clearFailedX3dhForPeer(it) }
                }
            }

            // Step 1: verifica integrità chiavi locali
            onStep?.invoke(RealignStep.CHECKING_LOCAL_KEYS)
            val (_, localRepaired) = IdentityKeyManager.verifyAndRepairLocalBundle(appCtx, myUserId)
            if (localRepaired) {
                repairedSteps.add("local_keys_repaired")
            }

            // Step 2: verifica coerenza bundle sul server
            onStep?.invoke(RealignStep.CHECKING_SERVER_BUNDLE)
            val bundleStatus = verifyAndSyncLocalBundleWithServerSync(
                context = appCtx,
                userId = myUserId,
                forceRotate = false,
                allowOverwriteDifferentServerIdentity = false
            )
            when (bundleStatus) {
                BundleSyncStatus.UPLOADED -> repairedSteps.add("server_bundle_uploaded")
                BundleSyncStatus.SERVER_MISMATCH -> {
                    onStep?.invoke(RealignStep.BLOCKED_LOCAL_SERVER_MISMATCH)
                    return ChatRealignResult(
                        status = RealignStatus.BLOCKED_SERVER_MISMATCH,
                        repairedSteps = repairedSteps,
                        serverIdentityMismatch = true
                    )
                }
                BundleSyncStatus.IN_MEMORY_FALLBACK_BLOCKED -> {
                    shouldRecordCooldown = false
                    onStep?.invoke(RealignStep.FAILED_NETWORK)
                    return ChatRealignResult(status = RealignStatus.NETWORK_ERROR, repairedSteps = repairedSteps)
                }
                BundleSyncStatus.NETWORK_ERROR -> {
                    shouldRecordCooldown = false
                    if (forceRenegotiate) {
                        onStep?.invoke(RealignStep.FAILED_NETWORK)
                        return ChatRealignResult(status = RealignStatus.NETWORK_ERROR, repairedSteps = repairedSteps)
                    }
                }
                BundleSyncStatus.OK -> {}
            }

            // Step 3: scarica distribuzioni pendenti prima di rinegoziare
            onStep?.invoke(RealignStep.SYNCING_DISTRIBUTIONS)
            val distRes = syncDistributionsDetailed(appCtx, myUserId, 0)
            if (distRes.appliedCount > 0) {
                repairedSteps.add("distributions_synced")
            }

            // Step 4: verifica identità peer (TOFU fail-closed)
            onStep?.invoke(RealignStep.CHECKING_PEER_IDENTITY)
            val effectivePeerIds = if (isPrivateChat) {
                val p = peerId.takeIf { it > 0 } ?: members.firstOrNull { it.userId != myUserId }?.userId ?: -1
                if (p > 0) listOf(p) else emptyList()
            } else {
                members.map { it.userId }.filter { it > 0 && it != myUserId }.distinct()
            }

            if (effectivePeerIds.isNotEmpty()) {
                syncPeerIdentityKeysSync(
                    context = appCtx,
                    myUserId = myUserId,
                    peerIds = effectivePeerIds,
                    minIntervalMs = if (forceRenegotiate || failedMessageIds.isNotEmpty()) 0L else 60_000L
                )
            }

            val blockedPeers = effectivePeerIds.filter {
                IdentityKeyManager.getTrustedIdentity(appCtx, it)?.trustState == TrustedIdentityEntity.STATE_KEY_CHANGED
            }

            if (isPrivateChat) {
                val resolvedPeer = effectivePeerIds.firstOrNull() ?: -1
                if (resolvedPeer <= 0) {
                    shouldRecordCooldown = false
                    onStep?.invoke(RealignStep.COMPLETED)
                    return ChatRealignResult(status = RealignStatus.ALIGNED, repairedSteps = repairedSteps)
                }
                SecurePrefs.get(appCtx).edit().putInt(prefPeerLastGroupId(resolvedPeer), groupId).apply()

                if (blockedPeers.contains(resolvedPeer)) {
                    onStep?.invoke(RealignStep.BLOCKED_PEER_KEY_CHANGED)
                    return ChatRealignResult(
                        status = RealignStatus.BLOCKED_PEER_KEY_CHANGED,
                        repairedSteps = repairedSteps,
                        blockedPeerIds = blockedPeers
                    )
                }

                val primaryKey = DoubleRatchetHelper.pairwiseSessionKey(resolvedPeer)
                val hadCorruptedSession = DoubleRatchetHelper.hasCorruptedSession(primaryKey)
                if (hadCorruptedSession) {
                    DoubleRatchetHelper.resetSessionKeepVault(primaryKey)
                    repairedSteps.add("corrupted_dr_session_cleared")
                }

                // Prova fino agli ultimi 5 handshake X3DH ricevuti dal peer (dal più recente)
                val peerDrMessages = messages.filter {
                    it.userId == resolvedPeer && it.message.startsWith(DoubleRatchetHelper.DR_PREFIX) && !it.isViewOnce
                }
                val candidateX3dhMsgs = peerDrMessages.filter {
                    DoubleRatchetHelper.extractX3dhInitHeader(it.message) != null
                }.takeLast(5).reversed()

                if (candidateX3dhMsgs.isNotEmpty() && (!DoubleRatchetHelper.hasHealthySendSession(primaryKey) || failedMessageIds.any { id -> candidateX3dhMsgs.any { it.id == id } })) {
                    for (cand in candidateX3dhMsgs) {
                        val decrypted = decryptPairwiseMessage(
                            context = appCtx,
                            myUserId = myUserId,
                            peerUserId = resolvedPeer,
                            drPayload = cand.message,
                            messageId = cand.id,
                            peerDeviceNum = cand.senderDeviceNum
                        )
                        if (decrypted != null) {
                            repairedSteps.add("accepted_peer_x3dh")
                            break
                        }
                    }
                }

                val stillHasPeerDecryptFailure = peerDrMessages.any {
                    failedMessageIds.contains(it.id) && DoubleRatchetHelper.getVaultPlaintextForPayload(it.message) == null
                }
                val needsRenegotiation = forceRenegotiate ||
                    hadCorruptedSession ||
                    !DoubleRatchetHelper.hasHealthySendSession(primaryKey) ||
                    stillHasPeerDecryptFailure

                var renegotiatedLocally = false
                if (needsRenegotiation) {
                    onStep?.invoke(RealignStep.RENEGOTIATING_SESSION)
                    val pwRes = if (forceRenegotiate || hadCorruptedSession || stillHasPeerDecryptFailure) {
                        renegotiatePairwiseSessionSync(
                            context = appCtx,
                            myUserId = myUserId,
                            peerUserId = resolvedPeer,
                            groupId = groupId,
                            verifyBundle = false,
                            respectAdaptiveCooldown = !forceRenegotiate
                        )
                    } else {
                        ensurePairwiseSessionSync(appCtx, myUserId, resolvedPeer)
                    }

                    if (pwRes.keyChanged) {
                        onStep?.invoke(RealignStep.BLOCKED_PEER_KEY_CHANGED)
                        return ChatRealignResult(
                            status = RealignStatus.BLOCKED_PEER_KEY_CHANGED,
                            repairedSteps = repairedSteps,
                            blockedPeerIds = listOf(resolvedPeer)
                        )
                    }
                    if (pwRes.fallbackNoBundle) {
                        shouldRecordCooldown = false
                        onStep?.invoke(RealignStep.FAILED_NETWORK)
                        return ChatRealignResult(
                            status = RealignStatus.PEER_BUNDLE_MISSING,
                            repairedSteps = repairedSteps,
                            peerBundleMissing = true
                        )
                    }
                    if (!pwRes.ready) {
                        shouldRecordCooldown = false
                        onStep?.invoke(RealignStep.FAILED_NETWORK)
                        return ChatRealignResult(
                            status = RealignStatus.NETWORK_ERROR,
                            repairedSteps = repairedSteps
                        )
                    }
                    renegotiatedLocally = true
                    repairedSteps.add("pairwise_session_renegotiated")
                }

                // Avoid dual simultaneous reset: if we just renegotiated and sent pairwise_rekey, pass resetPairwise = false
                if (stillHasPeerDecryptFailure) {
                    onStep?.invoke(RealignStep.REQUESTING_PEER_KEYS)
                    val latestFailedId = peerDrMessages.lastOrNull {
                        failedMessageIds.contains(it.id) && DoubleRatchetHelper.getVaultPlaintextForPayload(it.message) == null
                    }?.id ?: 0
                    val sent = sendRecoveryRequestSync(
                        appCtx = appCtx,
                        myUserId = myUserId,
                        peerUserId = resolvedPeer,
                        groupId = groupId,
                        type = DIST_TYPE_PAIRWISE_REKEY_REQUEST,
                        resetPairwise = !renegotiatedLocally
                    )
                    if (sent && latestFailedId > 0) {
                        markMessagesHealedUpTo(appCtx, groupId, resolvedPeer, latestFailedId)
                        repairedSteps.add("pairwise_rekey_requested")
                    }
                    onStep?.invoke(RealignStep.COMPLETED)
                    return ChatRealignResult(
                        status = if (sent) RealignStatus.RECOVERY_REQUESTED else RealignStatus.AUTO_REPAIRED,
                        repairedSteps = repairedSteps
                    )
                }

                onStep?.invoke(RealignStep.COMPLETED)
                return ChatRealignResult(
                    status = if (repairedSteps.isEmpty()) RealignStatus.ALIGNED else RealignStatus.AUTO_REPAIRED,
                    repairedSteps = repairedSteps
                )
            } else {
                // Chat di gruppo (Sender Keys SK1/SK2): reset pairwise SOLO per i sender falliti!
                val myDeviceNum = IdentityKeyManager.getMyDeviceNum(appCtx, myUserId)
                val hadOwnSk = SenderKeyHelper.hasOwnSenderKey(groupId, myUserId, myDeviceNum)
                if (!hadOwnSk || forceRenegotiate) {
                    clearGroupDistributionCache(appCtx, groupId)
                    SenderKeyHelper.rotateMySenderKey(groupId, myUserId, myDeviceNum)
                    repairedSteps.add("sender_key_rotated")
                }

                val failedSkBySender = HashMap<Pair<Int, Int>, Message>()
                if (failedMessageIds.isNotEmpty()) {
                    for (msg in messages) {
                        if (msg.userId <= 0 || (msg.userId == myUserId && msg.senderDeviceNum == myDeviceNum) || msg.isViewOnce) continue
                        if (!failedMessageIds.contains(msg.id)) continue
                        if (SenderKeyHelper.isSkPayload(msg.message)) {
                            val key = msg.userId to msg.senderDeviceNum.coerceAtLeast(1)
                            val prev = failedSkBySender[key]
                            if (prev == null || msg.id > prev.id) {
                                failedSkBySender[key] = msg
                            }
                        }
                    }
                }
                val failingSenderIds = failedSkBySender.keys.map { it.first }.toSet()

                onStep?.invoke(RealignStep.DISTRIBUTING_SENDER_KEY)
                val grpRes = ensureGroupSenderKeyDistributedSync(
                    context = appCtx,
                    myUserId = myUserId,
                    groupId = groupId,
                    members = members,
                    membershipEpoch = membershipEpoch,
                    forceResetPairwise = forceRenegotiate,
                    resetPairwiseForPeers = failingSenderIds
                )
                if (grpRes.ready && (forceRenegotiate || !hadOwnSk || failingSenderIds.isNotEmpty())) {
                    repairedSteps.add("sender_key_distributed")
                }

                val allBlocked = (blockedPeers + grpRes.blockedPeers).distinct()
                var requestedCount = 0
                if (failedSkBySender.isNotEmpty()) {
                    onStep?.invoke(RealignStep.REQUESTING_PEER_KEYS)
                    for ((senderPair, failedMsg) in failedSkBySender) {
                        val (senderId, senderDev) = senderPair
                        if (allBlocked.contains(senderId)) continue
                        if (!IdentityKeyManager.isIdentityAllowedForSend(appCtx, senderId, senderDev)) continue
                        val hdr = SenderKeyHelper.parseEnvelopeHeader(failedMsg.message) ?: continue
                        val sent = sendRecoveryRequestSync(
                            appCtx = appCtx,
                            myUserId = myUserId,
                            peerUserId = senderId,
                            groupId = groupId,
                            type = DIST_TYPE_SENDER_KEY_REQUEST,
                            failedChainId = hdr.chainId,
                            resetPairwise = !forceRenegotiate, // avoid double-reset if we already reset above
                            peerDeviceNum = senderDev
                        )
                        if (sent) {
                            markMessagesHealedUpTo(appCtx, groupId, senderId, failedMsg.id)
                            requestedCount++
                        }
                    }
                    if (requestedCount > 0) {
                        repairedSteps.add("sender_key_requested_$requestedCount")
                    }
                }

                if (allBlocked.isNotEmpty()) {
                    onStep?.invoke(RealignStep.BLOCKED_PEER_KEY_CHANGED)
                    return ChatRealignResult(
                        status = RealignStatus.BLOCKED_PEER_KEY_CHANGED,
                        repairedSteps = repairedSteps,
                        blockedPeerIds = allBlocked
                    )
                }
                if (grpRes.networkError && repairedSteps.isEmpty()) {
                    shouldRecordCooldown = false
                    onStep?.invoke(RealignStep.FAILED_NETWORK)
                    return ChatRealignResult(status = RealignStatus.NETWORK_ERROR, repairedSteps = repairedSteps)
                }
                onStep?.invoke(RealignStep.COMPLETED)
                return ChatRealignResult(
                    status = when {
                        requestedCount > 0 -> RealignStatus.RECOVERY_REQUESTED
                        repairedSteps.isNotEmpty() -> RealignStatus.AUTO_REPAIRED
                        else -> RealignStatus.ALIGNED
                    },
                    repairedSteps = repairedSteps
                )
            }
        } finally {
            if (shouldRecordCooldown) {
                lastChatRealignMs[groupId] = System.currentTimeMillis()
            }
            realigningGroups.remove(groupId)
        }
    }

    private fun maybeRotateLocalPreKeysQuietly(appCtx: Context, userId: Int) {
        if (isInMemoryPrefsFallback()) return
        val now = System.currentTimeMillis()
        if (now - lastAutoRotateMs < 30_000L) return
        val ok = ensureLocalBundleUploadedSync(appCtx, userId, forceRotate = false)
        if (ok) {
            lastAutoRotateMs = System.currentTimeMillis()
        }
    }

    private fun resetAndEnsurePairwiseSessionSync(
        appCtx: Context,
        myUserId: Int,
        peerUserId: Int,
        peerDeviceNum: Int = 1,
        remoteBundleOpt: IdentityKeyManager.RemotePreKeyBundle? = null
    ): PairwiseResult {
        val effDev = peerDeviceNum.coerceAtLeast(1)
        val myDeviceNum = IdentityKeyManager.getMyDeviceNum(appCtx, myUserId)
        if (myUserId <= 0 || peerUserId <= 0 || (myUserId == peerUserId && effDev == myDeviceNum)) {
            return PairwiseResult(ready = false)
        }
        val primaryKey = DoubleRatchetHelper.pairwiseSessionKey(peerUserId, effDev)
        val prevPrimaryJson: String?

        synchronized(pairwiseLock) {
            val existingTrust = IdentityKeyManager.getTrustedIdentity(appCtx, peerUserId, effDev)
            if (existingTrust?.trustState == TrustedIdentityEntity.STATE_KEY_CHANGED) {
                return PairwiseResult(ready = false, keyChanged = true)
            }
            prevPrimaryJson = DoubleRatchetHelper.exportSessionJson(primaryKey)
        }

        // Fetch bundle OUTSIDE pairwiseLock
        val remoteBundle = remoteBundleOpt ?: run {
            val (fetched, err) = fetchRemoteBundleSync(myUserId, peerUserId, effDev)
            if (fetched == null) {
                return err ?: PairwiseResult(ready = false, networkError = true)
            }
            fetched
        }
        if (!IdentityKeyManager.verifyRemoteBundle(remoteBundle)) {
            return PairwiseResult(ready = false)
        }

        return synchronized(pairwiseLock) {
            val tofu = IdentityKeyManager.evaluateOrPinIdentity(
                context = appCtx,
                peerUserId = peerUserId,
                ikSignPubB64 = remoteBundle.ikSignPubB64,
                ikDhPubB64 = remoteBundle.ikDhPubB64,
                deviceNum = effDev,
                authByDeviceNum = remoteBundle.authByDeviceNum,
                authCertSig = remoteBundle.authCertSig,
                authCertTs = remoteBundle.authCertTs,
                platform = remoteBundle.platform,
                isPrimary = remoteBundle.isPrimary ?: (effDev == 1)
            )
            if (!tofu.allowed || tofu.keyChanged) {
                if (tofu.keyChanged) {
                    DoubleRatchetHelper.resetSessionKeepVault(primaryKey)
                    notifyIdentityKeyChanged(appCtx, peerUserId)
                }
                return PairwiseResult(ready = false, keyChanged = true)
            }

            pushAltSessionLocked(peerUserId, prevPrimaryJson, effDev)
            DoubleRatchetHelper.resetSessionKeepVault(primaryKey)
            val initiated = X3dhHelper.initiateSession(
                myUserId = myUserId,
                remoteBundle = remoteBundle,
                sessionAliasKey = primaryKey,
                context = appCtx,
                myDeviceNum = myDeviceNum
            )
            if (initiated == null) {
                DoubleRatchetHelper.importSessionJson(primaryKey, prevPrimaryJson)
            }
            PairwiseResult(ready = (initiated != null))
        }
    }

    private fun recoveryCanonicalData(req: KeyRecoveryRequestPayload): ByteArray =
        "CC-KREQ-v1|${req.type}|${req.groupId}|${req.requesterId}|${req.failedChainId}|${if (req.resetPairwise) 1 else 0}|${req.timestamp}"
            .toByteArray(Charsets.UTF_8)

    internal fun buildSignedRecoveryRequest(
        context: Context? = null,
        myUserId: Int,
        groupId: Int,
        type: String,
        failedChainId: Int = 0,
        resetPairwise: Boolean = true
    ): KeyRecoveryRequestPayload? {
        if (myUserId <= 0 || groupId <= 0) return null
        val myIdentity = IdentityKeyManager.ensureLocalIdentity(context, myUserId)
        val unsigned = KeyRecoveryRequestPayload(
            type = type,
            groupId = groupId,
            requesterId = myUserId,
            failedChainId = failedChainId,
            resetPairwise = resetPairwise,
            timestamp = System.currentTimeMillis(),
            sigB64 = ""
        )
        val sig = EcdhHelper.signData(myIdentity.ikSignPrivB64, recoveryCanonicalData(unsigned)) ?: return null
        return unsigned.copy(sigB64 = sig)
    }

    private fun verifyRecoveryRequestDetailed(
        context: Context? = null,
        expectedSenderId: Int,
        payloadJson: String,
        expectedGroupId: Int = 0,
        myUserId: Int = 0,
        expectedType: String = "",
        distributionId: Long = 0L,
        expectedSenderDeviceNum: Int = 1
    ): RecoveryVerifyOutcome {
        val effDev = expectedSenderDeviceNum.coerceAtLeast(1)
        if (expectedSenderId <= 0 || payloadJson.isBlank()) {
            return RecoveryVerifyOutcome(RecoveryVerifyStatus.INVALID)
        }
        val req = try {
            gson.fromJson(payloadJson, KeyRecoveryRequestPayload::class.java)
        } catch (_: Exception) {
            return RecoveryVerifyOutcome(RecoveryVerifyStatus.INVALID)
        } ?: return RecoveryVerifyOutcome(RecoveryVerifyStatus.INVALID)

        if (req.requesterId != expectedSenderId || req.groupId <= 0 || req.sigB64.isBlank()) {
            return RecoveryVerifyOutcome(RecoveryVerifyStatus.INVALID)
        }
        if (expectedType.isNotBlank() && req.type != expectedType) {
            return RecoveryVerifyOutcome(RecoveryVerifyStatus.INVALID)
        }
        if (expectedGroupId > 0 && req.groupId != expectedGroupId) {
            return RecoveryVerifyOutcome(RecoveryVerifyStatus.INVALID)
        }
        if (req.type != DIST_TYPE_SENDER_KEY_REQUEST && req.type != DIST_TYPE_PAIRWISE_REKEY_REQUEST) {
            return RecoveryVerifyOutcome(RecoveryVerifyStatus.INVALID)
        }

        // Timestamp freshness bound (reject stale multi-day replays)
        val now = System.currentTimeMillis()
        if (req.timestamp <= 0L || kotlin.math.abs(now - req.timestamp) > RECOVERY_MAX_AGE_MS) {
            return RecoveryVerifyOutcome(RecoveryVerifyStatus.INVALID)
        }

        val prefs = context?.let { try { SecurePrefs.get(it) } catch (_: Exception) { null } }
        if (distributionId > 0L && prefs != null) {
            val wmKey = prefLastRecoveryReqDistId(req.type, req.groupId, expectedSenderId, effDev)
            val prevWm = prefs.getLong(wmKey, 0L)
            if (distributionId <= prevWm) {
                return RecoveryVerifyOutcome(RecoveryVerifyStatus.INVALID)
            }
        }

        val peerTrust = IdentityKeyManager.getTrustedIdentity(context, expectedSenderId, effDev)
            ?: (if (context != null && myUserId > 0) fetchAndPinPeerIdentitySync(context, myUserId, expectedSenderId, effDev) else null)
            ?: return RecoveryVerifyOutcome(if (myUserId <= 0) RecoveryVerifyStatus.INVALID else RecoveryVerifyStatus.NETWORK_ERROR)

        if (peerTrust.trustState == TrustedIdentityEntity.STATE_KEY_CHANGED) {
            logWarnDebug("Richiesta recovery in attesa (TOFU STATE_KEY_CHANGED) per peer=$expectedSenderId dev=$effDev")
            return RecoveryVerifyOutcome(RecoveryVerifyStatus.BLOCKED_TOFU)
        }
        val sigOk = EcdhHelper.verifySignature(
            pubB64 = peerTrust.ikSignPubB64,
            dataBytes = recoveryCanonicalData(req),
            sigB64 = req.sigB64
        )
        return if (sigOk) {
            if (distributionId > 0L && prefs != null) {
                val wmKey = prefLastRecoveryReqDistId(req.type, req.groupId, expectedSenderId, effDev)
                prefs.edit().putLong(wmKey, distributionId).apply()
            }
            RecoveryVerifyOutcome(RecoveryVerifyStatus.VALID, req)
        } else {
            RecoveryVerifyOutcome(RecoveryVerifyStatus.INVALID)
        }
    }

    internal fun verifyRecoveryRequest(
        context: Context? = null,
        expectedSenderId: Int,
        payloadJson: String,
        expectedGroupId: Int = 0,
        myUserId: Int = 0,
        expectedType: String = "",
        distributionId: Long = 0L,
        expectedSenderDeviceNum: Int = 1
    ): KeyRecoveryRequestPayload? {
        val outcome = verifyRecoveryRequestDetailed(
            context = context,
            expectedSenderId = expectedSenderId,
            payloadJson = payloadJson,
            expectedGroupId = expectedGroupId,
            myUserId = myUserId,
            expectedType = expectedType,
            distributionId = distributionId,
            expectedSenderDeviceNum = expectedSenderDeviceNum
        )
        return if (outcome.status == RecoveryVerifyStatus.VALID) outcome.request else null
    }

    private fun sendRecoveryRequestSync(
        appCtx: Context,
        myUserId: Int,
        peerUserId: Int,
        groupId: Int,
        type: String,
        failedChainId: Int = 0,
        resetPairwise: Boolean = true,
        peerDeviceNum: Int = 1
    ): Boolean {
        val effDev = peerDeviceNum.coerceAtLeast(1)
        val myDeviceNum = IdentityKeyManager.getMyDeviceNum(appCtx, myUserId)
        if (myUserId <= 0 || peerUserId <= 0 || (myUserId == peerUserId && effDev == myDeviceNum) || groupId <= 0) return false
        val cooldownKey = if (effDev <= 1) "$type:$groupId:$peerUserId" else "$type:$groupId:$peerUserId:$effDev"
        val now = System.currentTimeMillis()
        val bo = loadRecoveryBackoff(appCtx, cooldownKey)
        if (bo.attempts >= RECOVERY_MAX_ATTEMPTS || now < bo.nextAllowedAtMs) return false

        val trust = IdentityKeyManager.getTrustedIdentity(appCtx, peerUserId, effDev)
        if (trust?.trustState == TrustedIdentityEntity.STATE_KEY_CHANGED) return false

        val signedReq = buildSignedRecoveryRequest(
            context = appCtx,
            myUserId = myUserId,
            groupId = groupId,
            type = type,
            failedChainId = failedChainId,
            resetPairwise = resetPairwise
        ) ?: return false

        return try {
            val epoch = SecurePrefs.get(appCtx).getInt("membership_epoch_$groupId", 1)
            val resp = ApiClient.instance.sendKeyDistribution(
                userId = myUserId,
                groupId = groupId,
                recipientId = peerUserId,
                recipientDeviceNum = effDev,
                epoch = epoch,
                distType = type,
                payload = gson.toJson(signedReq)
            ).execute()
            val ok = resp.isSuccessful && resp.body()?.status == "success"
            if (ok) {
                val nextAttempts = bo.attempts + 1
                val nextDelay = computeAdaptiveBackoffMs(nextAttempts).coerceAtLeast(RECOVERY_COOLDOWN_MS)
                saveRecoveryBackoff(appCtx, cooldownKey, BackoffState(nextAttempts, System.currentTimeMillis() + nextDelay))
            } else {
                saveRecoveryBackoff(appCtx, cooldownKey, BackoffState(bo.attempts, System.currentTimeMillis() + RECOVERY_COOLDOWN_MS))
            }
            ok
        } catch (e: Exception) {
            logWarnDebug("Errore invio $type a peer=$peerUserId dev=$effDev: ${e.message}")
            saveRecoveryBackoff(appCtx, cooldownKey, BackoffState(bo.attempts, System.currentTimeMillis() + RECOVERY_COOLDOWN_MS))
            false
        }
    }

    private fun fulfillSenderKeyRequestSync(
        appCtx: Context,
        myUserId: Int,
        req: KeyRecoveryRequestPayload,
        fallbackEpoch: Int,
        requesterDeviceNum: Int = 1
    ): Boolean {
        val effDev = requesterDeviceNum.coerceAtLeast(1)
        val myDeviceNum = IdentityKeyManager.getMyDeviceNum(appCtx, myUserId)
        if (myUserId <= 0 || req.requesterId <= 0 || req.groupId <= 0 || (req.requesterId == myUserId && effDev == myDeviceNum)) return false
        val prefs = SecurePrefs.get(appCtx)
        prefs.edit().remove(prefGroupPeerDist(req.groupId, req.requesterId, effDev)).commit()

        val pwRes = if (req.resetPairwise) {
            resetAndEnsurePairwiseSessionSync(appCtx, myUserId, req.requesterId, effDev)
        } else {
            ensurePairwiseSessionForDeviceSync(appCtx, myUserId, req.requesterId, effDev)
        }
        if (!pwRes.ready || pwRes.keyChanged) return false

        val myIdentity = IdentityKeyManager.ensureLocalIdentity(appCtx, myUserId)
        val (stateChainId, epoch, encryptedDist) = synchronized(groupDistLock) {
            val state = SenderKeyHelper.getOrCreateMySenderKey(req.groupId, myUserId, myDeviceNum)
            val ep = prefs.getInt("membership_epoch_${req.groupId}", fallbackEpoch.coerceAtLeast(1))
            val distJson = SenderKeyHelper.exportDistributionJson(
                groupId = req.groupId,
                myUserId = myUserId,
                myIkSignPrivB64 = myIdentity.ikSignPrivB64,
                myDeviceNum = myDeviceNum,
                epoch = ep
            )
            val enc = DoubleRatchetHelper.encryptMessage(
                DoubleRatchetHelper.pairwiseSessionKey(req.requesterId, effDev),
                distJson
            )
            Triple(state.chainId, ep, enc)
        }
        if (encryptedDist == null) return false

        return try {
            val sendResp = ApiClient.instance.sendKeyDistribution(
                userId = myUserId,
                groupId = req.groupId,
                recipientId = req.requesterId,
                recipientDeviceNum = effDev,
                epoch = epoch,
                distType = DIST_TYPE_SENDER_KEY,
                payload = encryptedDist
            ).execute()
            val ok = sendResp.isSuccessful && sendResp.body()?.status == "success"
            if (ok) {
                synchronized(groupDistLock) {
                    prefs.edit()
                        .putString(prefGroupPeerDist(req.groupId, req.requesterId, effDev), "$stateChainId:$epoch")
                        .commit()
                }
            }
            ok
        } catch (e: Exception) {
            logWarnDebug("Errore reinvio SenderKey su richiesta a peer=${req.requesterId} dev=$effDev: ${e.message}")
            false
        }
    }

    fun healUndecryptableMessagesAsync(
        context: Context,
        myUserId: Int,
        groupId: Int,
        isPrivateChat: Boolean,
        messages: List<Message>,
        failedMessageIds: Set<Int>
    ) {
        if (myUserId <= 0 || groupId <= 0 || failedMessageIds.isEmpty() || messages.isEmpty()) return
        val appCtx = context.applicationContext
        val snapshot = messages.toList()
        val failedIds = failedMessageIds.toSet()

        scope.launch {
            val myDeviceNum = IdentityKeyManager.getMyDeviceNum(appCtx, myUserId)
            // Inspect ALL failed messages per (sender, deviceNum)
            val latestFailedBySender = HashMap<Pair<Int, Int>, Message>()
            for (msg in snapshot) {
                if (msg.userId <= 0 || (msg.userId == myUserId && msg.senderDeviceNum == myDeviceNum) || msg.isViewOnce) continue
                if (!failedIds.contains(msg.id)) continue
                val isExpectedProtocol = if (isPrivateChat) {
                    msg.message.startsWith(DoubleRatchetHelper.DR_PREFIX)
                } else {
                    SenderKeyHelper.isSkPayload(msg.message)
                }
                if (!isExpectedProtocol) continue
                val key = msg.userId to msg.senderDeviceNum.coerceAtLeast(1)
                val prev = latestFailedBySender[key]
                if (prev == null || msg.id > prev.id) {
                    latestFailedBySender[key] = msg
                }
            }
            if (latestFailedBySender.isEmpty()) return@launch

            val prefs = SecurePrefs.get(appCtx)
            val now = System.currentTimeMillis()
            for ((senderPair, latestFailedMsg) in latestFailedBySender) {
                val (peerId, peerDev) = senderPair
                if (!IdentityKeyManager.isIdentityAllowedForSend(appCtx, peerId, peerDev)) continue

                val healedPrefKey = prefLastHealedMsgId(groupId, peerId)
                val healedAtKey = prefLastHealedAtMs(groupId, peerId)
                val lastHealedId = prefs.getInt(healedPrefKey, 0)
                val lastHealedAt = prefs.getLong(healedAtKey, 0L)
                // Allow retry for the same message ID after backoff TTL (60s+) if the recovery request was lost
                val ttlElapsed = lastHealedAt > 0L && (now - lastHealedAt) >= 60_000L
                if (latestFailedMsg.id <= lastHealedId && !ttlElapsed) continue

                if (!isPrivateChat) {
                    val hdr = SenderKeyHelper.parseEnvelopeHeader(latestFailedMsg.message) ?: continue
                    maybeRotateLocalPreKeysQuietly(appCtx, myUserId)
                    val sent = sendRecoveryRequestSync(
                        appCtx = appCtx,
                        myUserId = myUserId,
                        peerUserId = peerId,
                        groupId = groupId,
                        type = DIST_TYPE_SENDER_KEY_REQUEST,
                        failedChainId = hdr.chainId,
                        resetPairwise = true,
                        peerDeviceNum = peerDev
                    )
                    if (sent) {
                        markMessagesHealedUpTo(appCtx, groupId, peerId, latestFailedMsg.id)
                    }
                } else {
                    maybeRotateLocalPreKeysQuietly(appCtx, myUserId)
                    val sent = sendRecoveryRequestSync(
                        appCtx = appCtx,
                        myUserId = myUserId,
                        peerUserId = peerId,
                        groupId = groupId,
                        type = DIST_TYPE_PAIRWISE_REKEY_REQUEST,
                        resetPairwise = true,
                        peerDeviceNum = peerDev
                    )
                    if (sent) {
                        markMessagesHealedUpTo(appCtx, groupId, peerId, latestFailedMsg.id)
                    }
                }
            }
        }
    }

    /**
     * Rigenera la sessione pairwise X3DH + Double Ratchet con [peerUserId] senza perdere i messaggi nel Vault.
     */
    fun renegotiatePairwiseSessionSync(
        context: Context,
        myUserId: Int,
        peerUserId: Int,
        groupId: Int = 0,
        verifyBundle: Boolean = true,
        respectAdaptiveCooldown: Boolean = false,
        peerDeviceNum: Int = 1
    ): PairwiseResult {
        val effDev = peerDeviceNum.coerceAtLeast(1)
        val appCtx = context.applicationContext
        val myDeviceNum = IdentityKeyManager.getMyDeviceNum(appCtx, myUserId)
        if (myUserId <= 0 || peerUserId <= 0 || (myUserId == peerUserId && effDev == myDeviceNum)) {
            return PairwiseResult(ready = false)
        }
        IdentityKeyManager.init(appCtx)
        X3dhHelper.init(appCtx)
        clearFailedX3dhForPeer(peerUserId)

        if (verifyBundle) {
            ensureLocalBundleUploadedSync(appCtx, myUserId, forceRotate = false)
        }

        val primaryKey = DoubleRatchetHelper.pairwiseSessionKey(peerUserId, effDev)
        val now = System.currentTimeMillis()
        val prevRekeySent = lastRekeySentMs[peerUserId] ?: 0L
        val existingHealthy = DoubleRatchetHelper.hasHealthySendSession(primaryKey)
        val minCooldown = if (respectAdaptiveCooldown) REKEY_SEND_BASE_COOLDOWN_MS else 3_000L
        if (existingHealthy && (now - prevRekeySent) < minCooldown) {
            return PairwiseResult(ready = true)
        }

        val result = resetAndEnsurePairwiseSessionSync(appCtx, myUserId, peerUserId, effDev)
        val resolvedGroupId = if (groupId > 0) groupId else SecurePrefs.get(appCtx).getInt(prefPeerLastGroupId(peerUserId), 0)

        if (result.ready && resolvedGroupId > 0) {
            lastRekeySentMs[peerUserId] = System.currentTimeMillis()
            try {
                val rekeyControlJson = gson.toJson(PairwiseRekeyControlPayload(uid = myUserId))
                val drControl = DoubleRatchetHelper.encryptMessage(primaryKey, rekeyControlJson)
                if (drControl != null) {
                    ApiClient.instance.sendKeyDistribution(
                        userId = myUserId,
                        recipientId = peerUserId,
                        recipientDeviceNum = effDev,
                        groupId = resolvedGroupId,
                        distType = DIST_TYPE_PAIRWISE_REKEY,
                        payload = drControl
                    ).execute()
                }
            } catch (e: Exception) {
                logWarnDebug("Invio distribuzione pairwise_rekey non riuscito: ${e.message}")
            }
        }
        return result
    }

    // --- MULTI-DEVICE v80: DEVICE LINKING, CERTIFICATION & HISTORY SYNC ---

    fun refreshMyDeviceCertStatusAsync(context: Context, userId: Int) {
        if (userId <= 0) return
        val appCtx = context.applicationContext
        scope.launch {
            try {
                val resp = ApiClient.instance.listDevices().execute()
                val data = if (resp.isSuccessful && resp.body()?.status == "success") resp.body()?.data else null
                if (data != null) {
                    val myDevNum = data.myDeviceNum.coerceAtLeast(1)
                    IdentityKeyManager.setMyDeviceNum(appCtx, userId, myDevNum)
                    val me = data.devices.firstOrNull { it.isCurrent || it.deviceNum == myDevNum }
                    if (me != null) {
                        IdentityKeyManager.setMyDevicePrimary(appCtx, userId, me.isPrimary)
                        IdentityKeyManager.setMyDeviceCertified(appCtx, userId, me.certified || me.isPrimary)
                    }
                    LocalBroadcastManager.getInstance(appCtx).sendBroadcast(Intent(ACTION_DEVICES_CHANGED))
                }
            } catch (e: Exception) {
                logWarnDebug("refreshMyDeviceCertStatusAsync errore: ${e.message}")
            }
        }
    }

    /**
     * Imports a decrypted `history_sync` JSON payload from an own sibling device into the local encrypted
     * SQLCipher Vault (`dr_vault`) by matching message IDs against cached/fetched server ciphertexts.
     * Accepts both contract #14 (`message_id`/`sender_user_id`/`plaintext`) and #11 (`id`/`user_id`/`text`).
     */
    private fun importHistorySyncPayload(appCtx: Context, decryptedJson: String): Boolean {
        return try {
            val root = gson.fromJson(decryptedJson, JsonObject::class.java) ?: return false
            val arr = root.getAsJsonArray("messages") ?: return false
            if (arr.size() == 0) return false
            val fallbackGroupId = root.get("group_id")?.asInt ?: 0
            val vaultDao = AppDatabase.getInstance(appCtx).vaultDao()
            val myUserId = SecurePrefs.get(appCtx).getInt("USER_ID", -1)

            // Group imported plaintexts by groupId -> messageId
            val byGroup = HashMap<Int, MutableMap<Int, String>>()
            val rawItems = mutableListOf<HistorySyncItem>()
            for (elem in arr) {
                val obj = elem?.asJsonObject ?: continue
                val gId = obj.get("group_id")?.takeIf { !it.isJsonNull }?.asInt ?: fallbackGroupId
                val msgId = obj.get("message_id")?.takeIf { !it.isJsonNull }?.asInt
                    ?: obj.get("id")?.takeIf { !it.isJsonNull }?.asInt
                    ?: continue
                val text = obj.get("plaintext")?.takeIf { !it.isJsonNull }?.asString
                    ?: obj.get("text")?.takeIf { !it.isJsonNull }?.asString
                    ?: continue
                val isViewOnce = obj.get("is_view_once")?.takeIf { !it.isJsonNull }?.asBoolean ?: false
                if (gId <= 0 || msgId <= 0 || isViewOnce) continue

                val fileKey = obj.get("file_key")?.takeIf { !it.isJsonNull }?.asString
                val fileIv = obj.get("file_iv")?.takeIf { !it.isJsonNull }?.asString
                val msgType = obj.get("message_type")?.takeIf { !it.isJsonNull }?.asString ?: "text"
                val vaultText = if (!fileKey.isNullOrBlank() && !fileIv.isNullOrBlank() && !text.trimStart().startsWith("{")) {
                    gson.toJson(
                        FileMetadata(
                            name = obj.get("file_name")?.takeIf { !it.isJsonNull }?.asString ?: "file",
                            mime = obj.get("file_mime_type")?.takeIf { !it.isJsonNull }?.asString ?: "application/octet-stream",
                            size = obj.get("file_size")?.takeIf { !it.isJsonNull }?.asLong ?: 0L,
                            duration = obj.get("audio_duration")?.takeIf { !it.isJsonNull }?.asInt,
                            caption = text.ifBlank { null },
                            fileKeyHex = fileKey,
                            fileIvHex = fileIv,
                            msgType = msgType
                        )
                    )
                } else {
                    text
                }
                byGroup.computeIfAbsent(gId) { HashMap() }[msgId] = vaultText
                rawItems.add(
                    HistorySyncItem(
                        groupId = gId,
                        messageId = msgId,
                        senderUserId = obj.get("sender_user_id")?.takeIf { !it.isJsonNull }?.asInt
                            ?: obj.get("user_id")?.takeIf { !it.isJsonNull }?.asInt ?: 0,
                        senderDeviceNum = obj.get("sender_device_num")?.takeIf { !it.isJsonNull }?.asInt ?: 1,
                        clientMsgId = obj.get("client_msg_id")?.takeIf { !it.isJsonNull }?.asString,
                        username = obj.get("username")?.takeIf { !it.isJsonNull }?.asString,
                        timestamp = obj.get("timestamp")?.takeIf { !it.isJsonNull }?.asString ?: "",
                        plaintext = vaultText,
                        messageType = msgType,
                        isEdited = obj.get("is_edited")?.takeIf { !it.isJsonNull }?.asBoolean ?: false,
                        isViewOnce = false,
                        replyToMessageId = obj.get("reply_to_message_id")?.takeIf { !it.isJsonNull }?.asInt,
                        fileId = obj.get("file_id")?.takeIf { !it.isJsonNull }?.asInt,
                        fileName = obj.get("file_name")?.takeIf { !it.isJsonNull }?.asString,
                        fileMimeType = obj.get("file_mime_type")?.takeIf { !it.isJsonNull }?.asString,
                        fileSize = obj.get("file_size")?.takeIf { !it.isJsonNull }?.asLong,
                        audioDuration = obj.get("audio_duration")?.takeIf { !it.isJsonNull }?.asInt,
                        fileKey = fileKey,
                        fileIv = fileIv
                    )
                )
            }
            if (byGroup.isEmpty()) return false

            var storedCount = 0
            val nowMs = System.currentTimeMillis()
            for ((gId, plainById) in byGroup) {
                val localMsgs = runCatching {
                    runBlocking { LocalMessageManager.getMessagesForGroup(appCtx, gId) }
                }.getOrDefault(emptyList())
                val localIds = localMsgs.map { it.id }.toHashSet()
                val hasMissing = plainById.keys.any { it !in localIds }
                val serverMsgs = if (hasMissing && myUserId > 0) {
                    val fetched = runCatching {
                        val resp = ApiClient.instance.getMessages(groupId = gId, userId = myUserId, cacheBuster = nowMs).execute()
                        if (resp.isSuccessful && resp.body()?.status == "success") {
                            resp.body()?.data?.messages.orEmpty()
                        } else emptyList()
                    }.getOrDefault(emptyList())
                    if (fetched.isNotEmpty()) {
                        (localMsgs + fetched).distinctBy { it.id }
                    } else localMsgs
                } else {
                    localMsgs
                }

                for (sm in serverMsgs) {
                    val pt = plainById[sm.id] ?: continue
                    if (sm.message.startsWith(DoubleRatchetHelper.DR_PREFIX) || SenderKeyHelper.isSkPayload(sm.message)) {
                        val hash = DoubleRatchetHelper.sha256Hex(sm.message)
                        vaultDao.insertEntrySync(
                            VaultEntryEntity(
                                ciphertextHash = hash,
                                sessionId = "history_sync_g$gId",
                                plaintext = pt,
                                createdAt = nowMs
                            )
                        )
                        storedCount++
                    }
                }
            }

            if (storedCount > 0) {
                LocalBroadcastManager.getInstance(appCtx).sendBroadcast(Intent(ACTION_HISTORY_SYNCED))
            }
            storedCount > 0
        } catch (e: Exception) {
            logWarnDebug("Errore importHistorySyncPayload: ${e.message}")
            false
        }
    }

    /**
     * Encrypts and sends up to [maxMessages] recent decrypted plaintexts (excluding view-once)
     * to a newly linked/certified sibling device of [myUserId] via pairwise DR.
     */
    fun pushHistorySyncToDeviceSync(
        context: Context,
        myUserId: Int,
        targetDeviceNum: Int,
        maxMessages: Int = 300
    ): Int {
        val appCtx = context.applicationContext
        val myDeviceNum = IdentityKeyManager.getMyDeviceNum(appCtx, myUserId)
        val effTarget = targetDeviceNum.coerceAtLeast(1)
        if (myUserId <= 0 || effTarget == myDeviceNum) return 0

        val pwRes = ensurePairwiseSessionForDeviceSync(appCtx, myUserId, myUserId, effTarget)
        if (!pwRes.ready || pwRes.keyChanged) return 0

        val collected = mutableListOf<HistorySyncItem>()
        try {
            val gResp = ApiClient.instance.getUserGroups(userId = myUserId).execute()
            val groups = if (gResp.isSuccessful && gResp.body()?.status == "success") gResp.body()?.data.orEmpty() else emptyList()
            val prefs = SecurePrefs.get(appCtx)

            for (grp in groups) {
                if (collected.size >= maxMessages) break
                val msgs = runBlocking { LocalMessageManager.getMessagesForGroup(appCtx, grp.id) }
                if (msgs.isEmpty()) continue
                val recent = msgs.takeLast(60)
                val groupKey = prefs.getString("key_${grp.id}", "") ?: ""
                val groupIv = prefs.getString("iv_${grp.id}", "") ?: ""

                for (m in recent) {
                    if (collected.size >= maxMessages) break
                    if (m.isViewOnce || m.id <= 0) continue
                    val pt = when {
                        m.message.startsWith(DoubleRatchetHelper.DR_PREFIX) ->
                            DoubleRatchetHelper.getVaultPlaintextForPayload(m.message)
                        SenderKeyHelper.isSkPayload(m.message) ->
                            DoubleRatchetHelper.getVaultPlaintextForPayload(m.message)
                                ?: SenderKeyHelper.decryptGroupMessage(m.message)
                        groupKey.isNotBlank() && groupIv.isNotBlank() ->
                            EncryptionHelper.decrypt(m.message, groupKey, groupIv)
                        else -> null
                    } ?: continue

                    var outText = pt
                    var fKey: String? = null
                    var fIv: String? = null
                    var fName: String? = m.fileName
                    var fMime: String? = m.fileMimeType
                    var fSize: Long? = m.fileSize
                    var aDur: Int? = m.audioDuration
                    if (m.messageType != "text" && pt.trimStart().startsWith("{")) {
                        runCatching {
                            val meta = gson.fromJson(pt, FileMetadata::class.java)
                            if (meta != null) {
                                outText = meta.caption ?: ""
                                fKey = meta.fileKeyHex
                                fIv = meta.fileIvHex
                                fName = meta.name.ifBlank { fName }
                                fMime = meta.mime.ifBlank { fMime }
                                fSize = if (meta.size > 0) meta.size else fSize
                                aDur = meta.duration ?: aDur
                            }
                        }
                    }

                    collected.add(
                        HistorySyncItem(
                            groupId = grp.id,
                            messageId = m.id,
                            senderUserId = m.userId,
                            senderDeviceNum = m.senderDeviceNum.coerceAtLeast(1),
                            clientMsgId = m.clientMsgId,
                            username = m.username,
                            timestamp = m.timestamp,
                            plaintext = outText,
                            messageType = m.messageType,
                            isEdited = m.isEdited,
                            isViewOnce = false,
                            replyToMessageId = m.replyToMessageId,
                            fileId = m.fileId,
                            fileName = fName,
                            fileMimeType = fMime,
                            fileSize = fSize,
                            audioDuration = aDur,
                            fileKey = fKey,
                            fileIv = fIv
                        )
                    )
                }
            }
        } catch (e: Exception) {
            logWarnDebug("Errore raccolta messaggi history_sync: ${e.message}")
            return 0
        }

        if (collected.isEmpty()) return 0
        val chunks = collected.chunked(30)
        val sessionKey = DoubleRatchetHelper.pairwiseSessionKey(myUserId, effTarget)
        var sentItems = 0

        for ((idx, chunk) in chunks.withIndex()) {
            val payloadJson = gson.toJson(
                HistorySyncPayload(
                    type = DIST_TYPE_HISTORY_SYNC,
                    ver = 1,
                    chunkIndex = idx,
                    totalChunks = chunks.size,
                    messages = chunk
                )
            )
            val encrypted = synchronized(pairwiseLock) {
                DoubleRatchetHelper.encryptMessage(sessionKey, payloadJson)
            } ?: continue
            val chunkGroupId = chunk.firstOrNull()?.groupId ?: 0
            try {
                val r = ApiClient.instance.sendKeyDistribution(
                    userId = myUserId,
                    groupId = chunkGroupId,
                    recipientId = myUserId,
                    recipientDeviceNum = effTarget,
                    epoch = 1,
                    distType = DIST_TYPE_HISTORY_SYNC,
                    payload = encrypted
                ).execute()
                if (r.isSuccessful && r.body()?.status == "success") {
                    sentItems += chunk.size
                }
            } catch (e: Exception) {
                logWarnDebug("Errore invio chunk history_sync #$idx: ${e.message}")
            }
        }
        return sentItems
    }

    /**
     * Primary-device approval for a Web/secondary device QR link (`cryptionchat://link?...`).
     * Signs CC-DEV-CERT-v1 with our primary IK_sign, calls `link_device_approve`, and triggers background history sync.
     */
    fun approveDeviceLinkSync(
        context: Context,
        myUserId: Int,
        pairId: String,
        expectedFingerprint: String? = null
    ): Triple<Boolean, Int, String?> {
        val appCtx = context.applicationContext
        return try {
            val infoResp = ApiClient.instance.linkDeviceInfo(pairId = pairId).execute()
            val info = if (infoResp.isSuccessful && infoResp.body()?.status == "success") infoResp.body()?.data else null
            if (info == null) {
                return Triple(false, 0, infoResp.body()?.message ?: "Link expired or invalid")
            }
            if (!expectedFingerprint.isNullOrBlank()) {
                val cleanExpected = expectedFingerprint.replace("[^0-9A-Fa-f]".toRegex(), "").uppercase()
                val fullActual = DoubleRatchetHelper.sha256Hex(info.identitySignKey).uppercase()
                if (cleanExpected.isNotBlank() && !fullActual.startsWith(cleanExpected)) {
                    return Triple(false, 0, "Fingerprint mismatch")
                }
            }
            val certTs = System.currentTimeMillis()
            val targetDevNum = info.nextDeviceNum.coerceAtLeast(2)
            val (sig, signedTs) = IdentityKeyManager.signDeviceCert(
                context = appCtx,
                myUserId = myUserId,
                targetDeviceNum = targetDevNum,
                devIkSignPubB64 = info.identitySignKey,
                devIkDhPubB64 = info.identityDhKey,
                certTs = certTs
            ) ?: return Triple(false, 0, "Failed to sign device certificate")

            val approveResp = ApiClient.instance.linkDeviceApprove(
                pairId = pairId,
                targetDeviceNum = null,
                authCertSig = sig,
                authCertTs = signedTs
            ).execute()
            if (!approveResp.isSuccessful || approveResp.body()?.status != "success") {
                return Triple(false, 0, approveResp.body()?.message ?: "Approval failed")
            }
            val assignedDevNum = approveResp.body()?.data?.deviceNum?.takeIf { it > 0 } ?: targetDevNum
            // Kick off history sync with retry backoff (3s / 6s / 12s) until the new device uploads its key bundle
            scope.launch {
                val delays = longArrayOf(3_000L, 6_000L, 12_000L)
                for (d in delays) {
                    try {
                        kotlinx.coroutines.delay(d)
                        val sent = pushHistorySyncToDeviceSync(appCtx, myUserId, assignedDevNum)
                        if (sent > 0) break
                    } catch (_: Exception) {
                    }
                }
            }
            LocalBroadcastManager.getInstance(appCtx).sendBroadcast(Intent(ACTION_DEVICES_CHANGED))
            Triple(true, assignedDevNum, null)
        } catch (e: Exception) {
            Triple(false, 0, e.message ?: "Network error")
        }
    }

    fun certifySiblingDeviceSync(
        context: Context,
        myUserId: Int,
        targetDeviceNum: Int,
        devIkSignPubB64: String,
        devIkDhPubB64: String
    ): Boolean {
        val appCtx = context.applicationContext
        val certTs = System.currentTimeMillis()
        val (sig, signedTs) = IdentityKeyManager.signDeviceCert(
            context = appCtx,
            myUserId = myUserId,
            targetDeviceNum = targetDeviceNum,
            devIkSignPubB64 = devIkSignPubB64,
            devIkDhPubB64 = devIkDhPubB64,
            certTs = certTs
        ) ?: return false
        return try {
            val resp = ApiClient.instance.linkDeviceApprove(
                pairId = null,
                targetDeviceNum = targetDeviceNum,
                authCertSig = sig,
                authCertTs = signedTs
            ).execute()
            val ok = resp.isSuccessful && resp.body()?.status == "success"
            if (ok) {
                scope.launch {
                    try { pushHistorySyncToDeviceSync(appCtx, myUserId, targetDeviceNum) } catch (_: Exception) {}
                }
                LocalBroadcastManager.getInstance(appCtx).sendBroadcast(Intent(ACTION_DEVICES_CHANGED))
            }
            ok
        } catch (e: Exception) {
            logWarnDebug("certifySiblingDeviceSync errore: ${e.message}")
            false
        }
    }

    fun computeShortKeyFingerprint(pubKeyB64: String): String {
        return try {
            val md = java.security.MessageDigest.getInstance("SHA-256")
            val digest = md.digest(pubKeyB64.toByteArray(Charsets.UTF_8))
            digest.take(8).joinToString("") { "%02X".format(it) }
                .chunked(4)
                .joinToString(" ")
        } catch (_: Exception) {
            ""
        }
    }

    fun clearGroupDistributionCache(context: Context, groupId: Int) {
        if (groupId <= 0) return
        val prefs = SecurePrefs.get(context.applicationContext)
        val prefix = "sk_dist_${groupId}_"
        val editor = prefs.edit()
        prefs.all.keys.filter { it.startsWith(prefix) }.forEach { editor.remove(it) }
        editor.commit()
    }
}
