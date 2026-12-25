package com.lollo1344.cryptionchat

import android.content.Context
import android.content.Intent
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.PowerManager
import android.util.Log
import androidx.localbroadcastmanager.content.LocalBroadcastManager
import com.google.gson.Gson
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.EOFException
import java.io.File
import java.net.SocketException
import java.security.SecureRandom
import java.util.Collections
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

data class PendingMessage(
    val tempId: String,
    val userId: Int,
    val groupId: Int,
    val encryptedMessage: String,
    val replyToMessageId: Int?,
    val isViewOnce: Boolean,
    val mentionedUsersJson: String?,
    // Dati extra per la visualizzazione immediata (UI Ottimistica)
    val plainText: String,
    val username: String,
    val timestamp: String,
    val replyToUsername: String? = null,
    val replyToContent: String? = null,
    // --- CAMPI PER ALLEGATI E PERSISTENZA OFFLINE ---
    val isTextOnly: Boolean = true,
    val messageType: String = "text",
    val fileLocalPath: String? = null,
    val fileName: String? = null,
    val fileSize: Long? = null,
    val audioDuration: Int? = null,
    val fileMimeType: String? = null,
    val isMediaPrepared: Boolean = true,
    val isPrivateChat: Boolean = false,
    val groupName: String? = null,
    val e2eeVersion: Int = 2,
    val fileKeyHex: String? = null,
    val fileIvHex: String? = null,
    val seqId: Long = 0L,
    val createdAtMs: Long = System.currentTimeMillis(),
    val deliveryState: Int = PendingMessageManager.STATE_QUEUED,
    val sentAtMonotonicMs: Long = 0L,
    val envelopesJson: String? = null,
    val expectedDevices: String? = null
)

data class PendingGroupPreview(
    val previewText: String,
    val timestamp: String,
    val pendingCount: Int,
    val isSentAwaitingSync: Boolean
)

object PendingMessageManager {
    private const val TAG = "PendingMessageManager"

    const val ACTION_PENDING_QUEUE_UPDATED = "com.lollo1344.cryptionchat.PENDING_QUEUE_UPDATED"
    const val EXTRA_GROUP_ID = "extra_group_id"

    const val STATE_QUEUED = 0
    const val STATE_SENT_AWAITING_SYNC = 1

    const val RETRY_BACKOFF_BASE_MS = 2_000L
    const val RETRY_BACKOFF_MAX_MS = 60_000L
    private const val SENT_AWAITING_SYNC_TTL_MS = 120_000L

    interface OutboxStorageBackend {
        fun loadAllOrdered(): List<PendingMessage>
        fun insertOrReplace(message: PendingMessage): Long
        fun updateEncryption(
            tempId: String,
            encryptedMessage: String,
            fileKeyHex: String?,
            fileIvHex: String?,
            e2eeVersion: Int,
            envelopesJson: String? = null,
            expectedDevices: String? = null
        )
        fun updateMediaPrepared(
            tempId: String,
            fileLocalPath: String?,
            fileName: String?,
            fileSize: Long?,
            audioDuration: Int?,
            fileMimeType: String?,
            messageType: String,
            isMediaPrepared: Boolean,
            encryptedMessage: String,
            fileKeyHex: String?,
            fileIvHex: String?,
            e2eeVersion: Int
        )
        fun deleteByTempId(tempId: String)
        fun deleteByGroupId(groupId: Int)
        fun clearAll()
    }

    class InMemoryOutboxBackend : OutboxStorageBackend {
        private val seqGen = AtomicLong(1L)
        private val map = LinkedHashMap<String, PendingMessage>()

        @Synchronized
        override fun loadAllOrdered(): List<PendingMessage> = map.values.sortedBy { it.seqId }

        @Synchronized
        override fun insertOrReplace(message: PendingMessage): Long {
            val existingSeq = map[message.tempId]?.seqId
            val assignedSeq = when {
                existingSeq != null && existingSeq > 0L -> existingSeq
                message.seqId > 0L -> message.seqId
                else -> seqGen.getAndIncrement()
            }
            map[message.tempId] = message.copy(seqId = assignedSeq)
            return assignedSeq
        }

        @Synchronized
        override fun updateEncryption(
            tempId: String,
            encryptedMessage: String,
            fileKeyHex: String?,
            fileIvHex: String?,
            e2eeVersion: Int,
            envelopesJson: String?,
            expectedDevices: String?
        ) {
            val cur = map[tempId] ?: return
            map[tempId] = cur.copy(
                encryptedMessage = encryptedMessage,
                fileKeyHex = fileKeyHex ?: cur.fileKeyHex,
                fileIvHex = fileIvHex ?: cur.fileIvHex,
                e2eeVersion = e2eeVersion,
                envelopesJson = envelopesJson,
                expectedDevices = expectedDevices
            )
        }

        @Synchronized
        override fun updateMediaPrepared(
            tempId: String,
            fileLocalPath: String?,
            fileName: String?,
            fileSize: Long?,
            audioDuration: Int?,
            fileMimeType: String?,
            messageType: String,
            isMediaPrepared: Boolean,
            encryptedMessage: String,
            fileKeyHex: String?,
            fileIvHex: String?,
            e2eeVersion: Int
        ) {
            val cur = map[tempId] ?: return
            map[tempId] = cur.copy(
                fileLocalPath = fileLocalPath,
                fileName = fileName,
                fileSize = fileSize,
                audioDuration = audioDuration,
                fileMimeType = fileMimeType,
                messageType = messageType,
                isMediaPrepared = isMediaPrepared,
                encryptedMessage = if (encryptedMessage.isNotBlank()) encryptedMessage else cur.encryptedMessage,
                fileKeyHex = fileKeyHex ?: cur.fileKeyHex,
                fileIvHex = fileIvHex ?: cur.fileIvHex,
                e2eeVersion = e2eeVersion
            )
        }

        @Synchronized
        override fun deleteByTempId(tempId: String) {
            map.remove(tempId)
        }

        @Synchronized
        override fun deleteByGroupId(groupId: Int) {
            val toRemove = map.values.filter { it.groupId == groupId }.map { it.tempId }
            toRemove.forEach { map.remove(it) }
        }

        @Synchronized
        override fun clearAll() {
            map.clear()
        }
    }

    private class RoomOutboxBackend(context: Context) : OutboxStorageBackend {
        private val appCtx = context.applicationContext

        private fun dao(): PendingMessageDao = AppDatabase.getInstance(appCtx).pendingMessageDao()

        override fun loadAllOrdered(): List<PendingMessage> {
            return try {
                dao().getAllOrderedSync().map { e ->
                    PendingMessage(
                        tempId = e.tempId,
                        userId = e.userId,
                        groupId = e.groupId,
                        encryptedMessage = e.encryptedMessage,
                        replyToMessageId = e.replyToMessageId,
                        isViewOnce = e.isViewOnce,
                        mentionedUsersJson = e.mentionedUsersJson,
                        plainText = e.plainText,
                        username = e.username,
                        timestamp = e.timestamp,
                        replyToUsername = e.replyToUsername,
                        replyToContent = e.replyToContent,
                        isTextOnly = e.isTextOnly,
                        messageType = e.messageType,
                        fileLocalPath = e.fileLocalPath,
                        fileName = e.fileName,
                        fileSize = e.fileSize,
                        audioDuration = e.audioDuration,
                        fileMimeType = e.fileMimeType,
                        isMediaPrepared = e.isMediaPrepared,
                        isPrivateChat = e.isPrivateChat,
                        groupName = e.groupName,
                        e2eeVersion = e.e2eeVersion,
                        fileKeyHex = e.fileKeyHex,
                        fileIvHex = e.fileIvHex,
                        seqId = e.seqId,
                        createdAtMs = e.createdAtMs,
                        deliveryState = STATE_QUEUED,
                        envelopesJson = e.envelopesJson,
                        expectedDevices = e.expectedDevices
                    )
                }
            } catch (e: Exception) {
                safeLogE("Errore caricamento coda offline da SQLCipher", e)
                emptyList()
            }
        }

        override fun insertOrReplace(message: PendingMessage): Long {
            return try {
                val existingSeq = dao().getSeqIdByTempIdSync(message.tempId) ?: 0L
                val entity = PendingMessageEntity(
                    seqId = if (existingSeq > 0L) existingSeq else 0L,
                    tempId = message.tempId,
                    userId = message.userId,
                    groupId = message.groupId,
                    encryptedMessage = message.encryptedMessage,
                    replyToMessageId = message.replyToMessageId,
                    isViewOnce = message.isViewOnce,
                    mentionedUsersJson = message.mentionedUsersJson,
                    plainText = message.plainText,
                    username = message.username,
                    timestamp = message.timestamp,
                    replyToUsername = message.replyToUsername,
                    replyToContent = message.replyToContent,
                    isTextOnly = message.isTextOnly,
                    messageType = message.messageType,
                    fileLocalPath = message.fileLocalPath,
                    fileName = message.fileName,
                    fileSize = message.fileSize,
                    audioDuration = message.audioDuration,
                    fileMimeType = message.fileMimeType,
                    isMediaPrepared = message.isMediaPrepared,
                    isPrivateChat = message.isPrivateChat,
                    groupName = message.groupName,
                    e2eeVersion = message.e2eeVersion,
                    fileKeyHex = message.fileKeyHex,
                    fileIvHex = message.fileIvHex,
                    createdAtMs = message.createdAtMs,
                    envelopesJson = message.envelopesJson,
                    expectedDevices = message.expectedDevices
                )
                dao().insertOrReplaceSync(entity)
            } catch (e: Exception) {
                safeLogE("Errore salvataggio messaggio in coda offline", e)
                message.seqId
            }
        }

        override fun updateEncryption(
            tempId: String,
            encryptedMessage: String,
            fileKeyHex: String?,
            fileIvHex: String?,
            e2eeVersion: Int,
            envelopesJson: String?,
            expectedDevices: String?
        ) {
            try {
                dao().updateEncryptionSync(tempId, encryptedMessage, fileKeyHex, fileIvHex, e2eeVersion, envelopesJson, expectedDevices)
            } catch (e: Exception) {
                safeLogE("Errore aggiornamento cifratura outbox", e)
            }
        }

        override fun updateMediaPrepared(
            tempId: String,
            fileLocalPath: String?,
            fileName: String?,
            fileSize: Long?,
            audioDuration: Int?,
            fileMimeType: String?,
            messageType: String,
            isMediaPrepared: Boolean,
            encryptedMessage: String,
            fileKeyHex: String?,
            fileIvHex: String?,
            e2eeVersion: Int
        ) {
            try {
                dao().updateMediaPreparedSync(
                    tempId = tempId,
                    fileLocalPath = fileLocalPath,
                    fileName = fileName,
                    fileSize = fileSize,
                    audioDuration = audioDuration,
                    fileMimeType = fileMimeType,
                    messageType = messageType,
                    isMediaPrepared = isMediaPrepared,
                    encryptedMessage = encryptedMessage,
                    fileKeyHex = fileKeyHex,
                    fileIvHex = fileIvHex,
                    e2eeVersion = e2eeVersion
                )
            } catch (e: Exception) {
                safeLogE("Errore aggiornamento media outbox", e)
            }
        }

        override fun deleteByTempId(tempId: String) {
            try {
                dao().deleteByTempIdSync(tempId)
            } catch (e: Exception) {
                safeLogE("Errore rimozione messaggio da outbox", e)
            }
        }

        override fun deleteByGroupId(groupId: Int) {
            try {
                dao().deleteByGroupIdSync(groupId)
            } catch (e: Exception) {
                safeLogE("Errore pulizia gruppo outbox", e)
            }
        }

        override fun clearAll() {
            try {
                dao().clearAllSync()
            } catch (e: Exception) {
                safeLogE("Errore wipe outbox", e)
            }
        }
    }

    private sealed class EncryptOutcome {
        data class Ready(val message: PendingMessage) : EncryptOutcome()
        object BlockedByTofu : EncryptOutcome()
        object TransientFailure : EncryptOutcome()
    }

    private val monotonicOriginNs = System.nanoTime()
    internal fun nowMonotonicMs(): Long = ((System.nanoTime() - monotonicOriginNs) / 1_000_000L) + 10_000L

    private val pendingScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val pendingMessages = Collections.synchronizedList(mutableListOf<PendingMessage>())
    private val localSeqCounter = AtomicLong(1L)
    private val gson = Gson()
    private val secureRandom = SecureRandom()

    @Volatile
    private var appContext: Context? = null
    @Volatile
    private var storage: OutboxStorageBackend = InMemoryOutboxBackend()
    @Volatile
    private var initializedFromDisk = false
    private val initLock = Any()

    // Traccia gli ID attualmente sul socket per impedire qualsiasi duplicazione
    private val sendingMessageIds = Collections.synchronizedSet(mutableSetOf<String>())
    // Garantisce un solo worker sequenziale FIFO per ciascun gruppo
    private val activeGroupWorkers = ConcurrentHashMap.newKeySet<Int>()
    private val activeSendCounter = AtomicInteger(0)
    // Lock crittografico per gruppo: serializza fast-path UI e cold-path worker preservando contatori Double Ratchet
    private val groupCryptoLocks = ConcurrentHashMap<Int, Any>()
    // Backoff esponenziale per gruppo per azzerare il consumo batteria su segnale assente/debole
    private val groupFailureCounts = ConcurrentHashMap<Int, Int>()
    private val groupRetryAfterMs = ConcurrentHashMap<Int, Long>()
    private val blockedTofuGroups = ConcurrentHashMap.newKeySet<Int>()
    private val scheduledRetryJobs = ConcurrentHashMap<Int, Job>()

    fun computeRetryBackoffMs(consecutiveFailures: Int): Long {
        if (consecutiveFailures <= 0) return 0L
        val shift = (consecutiveFailures - 1).coerceAtMost(5)
        return (RETRY_BACKOFF_BASE_MS shl shift).coerceAtMost(RETRY_BACKOFF_MAX_MS)
    }

    internal fun setStorageForTests(backend: OutboxStorageBackend) {
        synchronized(initLock) {
            scheduledRetryJobs.values.forEach { it.cancel() }
            scheduledRetryJobs.clear()
            sendingMessageIds.clear()
            activeGroupWorkers.clear()
            groupFailureCounts.clear()
            groupRetryAfterMs.clear()
            blockedTofuGroups.clear()
            storage = backend
            synchronized(pendingMessages) {
                pendingMessages.clear()
                pendingMessages.addAll(backend.loadAllOrdered())
            }
            initializedFromDisk = true
        }
    }

    fun init(context: Context) {
        val appCtx = context.applicationContext
        appContext = appCtx
        if (initializedFromDisk && storage is RoomOutboxBackend) return
        synchronized(initLock) {
            if (initializedFromDisk && storage is RoomOutboxBackend) return
            val roomBackend = RoomOutboxBackend(appCtx)
            val persisted = roomBackend.loadAllOrdered()
            val validPersisted = mutableListOf<PendingMessage>()

            for (item in persisted) {
                if (!item.isTextOnly) {
                    val path = item.fileLocalPath
                    val localFile = if (!path.isNullOrBlank() && !path.startsWith("content://")) File(path) else null
                    if (localFile != null && localFile.exists() && localFile.length() > 0L) {
                        val readyItem = if (!item.isMediaPrepared) {
                            roomBackend.updateMediaPrepared(
                                tempId = item.tempId,
                                fileLocalPath = localFile.absolutePath,
                                fileName = item.fileName ?: localFile.name,
                                fileSize = localFile.length(),
                                audioDuration = item.audioDuration,
                                fileMimeType = item.fileMimeType,
                                messageType = item.messageType,
                                isMediaPrepared = true,
                                encryptedMessage = item.encryptedMessage,
                                fileKeyHex = item.fileKeyHex,
                                fileIvHex = item.fileIvHex,
                                e2eeVersion = item.e2eeVersion
                            )
                            item.copy(isMediaPrepared = true, fileSize = localFile.length())
                        } else {
                            item
                        }
                        validPersisted.add(readyItem)
                    } else {
                        // Allegato incompleto interrotto prima della copia locale: rimuovi per non bloccare FIFO
                        roomBackend.deleteByTempId(item.tempId)
                    }
                } else {
                    validPersisted.add(item)
                }
            }

            synchronized(pendingMessages) {
                val existingInRam = pendingMessages.toList()
                val persistedIds = validPersisted.map { it.tempId }.toHashSet()
                val newInRam = existingInRam.filter { it.tempId !in persistedIds }
                pendingMessages.clear()
                pendingMessages.addAll(validPersisted)
                for (ramItem in newInRam) {
                    if (ramItem.deliveryState == STATE_QUEUED) {
                        val seq = roomBackend.insertOrReplace(ramItem)
                        pendingMessages.add(ramItem.copy(seqId = seq))
                    } else {
                        pendingMessages.add(ramItem)
                    }
                }
                val maxSeq = pendingMessages.maxOfOrNull { it.seqId } ?: 0L
                if (maxSeq >= localSeqCounter.get()) {
                    localSeqCounter.set(maxSeq + 1L)
                }
            }
            storage = roomBackend
            initializedFromDisk = true
        }
    }

    fun <T> withGroupCryptoLock(groupId: Int, block: () -> T): T {
        val lock = groupCryptoLocks.computeIfAbsent(groupId) { Any() }
        return synchronized(lock) { block() }
    }

    fun isActivelySending(groupId: Int? = null): Boolean {
        return if (groupId != null) {
            activeGroupWorkers.contains(groupId)
        } else {
            activeSendCounter.get() > 0 || activeGroupWorkers.isNotEmpty()
        }
    }

    fun addMessage(message: PendingMessage) {
        var added = false
        val assignedSeq = localSeqCounter.getAndIncrement()
        val normalized = message.copy(
            seqId = if (message.seqId > 0L) message.seqId else assignedSeq,
            deliveryState = STATE_QUEUED
        )
        synchronized(pendingMessages) {
            if (pendingMessages.none { it.tempId == normalized.tempId }) {
                pendingMessages.add(normalized)
                added = true
            }
        }
        if (added) {
            val currentBackend = storage
            if (currentBackend is InMemoryOutboxBackend) {
                currentBackend.insertOrReplace(normalized)
            } else {
                pendingScope.launch {
                    currentBackend.insertOrReplace(normalized)
                }
            }
            notifyQueueUpdated(normalized.groupId)
        }
    }

    /**
     * Aggiorna il payload cifrato di un messaggio ottimistico già inserito in coda,
     * mantenendo intatto ordine FIFO e tempId e persistendo subito su SQLCipher.
     */
    fun markMessageEncrypted(
        tempId: String,
        encryptedMessage: String,
        fileKeyHex: String? = null,
        fileIvHex: String? = null,
        e2eeVersion: Int? = null,
        envelopesJson: String? = null,
        expectedDevices: String? = null
    ): Boolean {
        var groupIdToNotify = -1
        var effectiveVersion = 2
        val updated = synchronized(pendingMessages) {
            val idx = pendingMessages.indexOfFirst { it.tempId == tempId }
            if (idx == -1) return@synchronized false
            val cur = pendingMessages[idx]
            effectiveVersion = e2eeVersion ?: cur.e2eeVersion
            val next = cur.copy(
                encryptedMessage = encryptedMessage,
                fileKeyHex = fileKeyHex ?: cur.fileKeyHex,
                fileIvHex = fileIvHex ?: cur.fileIvHex,
                e2eeVersion = effectiveVersion,
                envelopesJson = envelopesJson,
                expectedDevices = expectedDevices
            )
            pendingMessages[idx] = next
            groupIdToNotify = cur.groupId
            true
        }
        if (!updated) return false

        groupRetryAfterMs.remove(groupIdToNotify)
        val currentBackend = storage
        if (currentBackend is InMemoryOutboxBackend) {
            currentBackend.updateEncryption(tempId, encryptedMessage, fileKeyHex, fileIvHex, effectiveVersion, envelopesJson, expectedDevices)
        } else {
            pendingScope.launch {
                currentBackend.updateEncryption(tempId, encryptedMessage, fileKeyHex, fileIvHex, effectiveVersion, envelopesJson, expectedDevices)
            }
        }
        return true
    }

    fun clearMessageEncryption(tempId: String) {
        synchronized(pendingMessages) {
            val idx = pendingMessages.indexOfFirst { it.tempId == tempId }
            if (idx != -1) {
                pendingMessages[idx] = pendingMessages[idx].copy(
                    encryptedMessage = "",
                    envelopesJson = null,
                    expectedDevices = null
                )
            }
        }
        val currentBackend = storage
        if (currentBackend is InMemoryOutboxBackend) {
            currentBackend.updateEncryption(tempId, "", null, null, 2, null, null)
        } else {
            pendingScope.launch {
                currentBackend.updateEncryption(tempId, "", null, null, 2, null, null)
            }
        }
    }

    fun markMediaPrepared(
        tempId: String,
        fileLocalPath: String,
        fileName: String,
        fileSize: Long,
        audioDuration: Int?,
        fileMimeType: String,
        messageType: String,
        encryptedMetadata: String = "",
        fileKeyHex: String? = null,
        fileIvHex: String? = null,
        e2eeVersion: Int = 2
    ): Boolean {
        var groupId = -1
        val updated = synchronized(pendingMessages) {
            val idx = pendingMessages.indexOfFirst { it.tempId == tempId }
            if (idx == -1) return@synchronized false
            val cur = pendingMessages[idx]
            groupId = cur.groupId
            pendingMessages[idx] = cur.copy(
                fileLocalPath = fileLocalPath,
                fileName = fileName,
                fileSize = fileSize,
                audioDuration = audioDuration ?: cur.audioDuration,
                fileMimeType = fileMimeType,
                messageType = messageType,
                isMediaPrepared = true,
                encryptedMessage = if (encryptedMetadata.isNotBlank()) encryptedMetadata else cur.encryptedMessage,
                fileKeyHex = fileKeyHex ?: cur.fileKeyHex,
                fileIvHex = fileIvHex ?: cur.fileIvHex,
                e2eeVersion = e2eeVersion
            )
            true
        }
        if (!updated) return false

        groupRetryAfterMs.remove(groupId)
        val currentBackend = storage
        if (currentBackend is InMemoryOutboxBackend) {
            currentBackend.updateMediaPrepared(
                tempId, fileLocalPath, fileName, fileSize, audioDuration,
                fileMimeType, messageType, true, encryptedMetadata, fileKeyHex, fileIvHex, e2eeVersion
            )
        } else {
            pendingScope.launch {
                currentBackend.updateMediaPrepared(
                    tempId, fileLocalPath, fileName, fileSize, audioDuration,
                    fileMimeType, messageType, true, encryptedMetadata, fileKeyHex, fileIvHex, e2eeVersion
                )
            }
        }
        notifyQueueUpdated(groupId)
        return true
    }

    /**
     * Transizione istantanea a "Inviato (✓)" subito dopo HTTP 200 di send_message / send_file:
     * rimuove subito dalla tabella persistente (zero rischio di doppio invio al riavvio)
     * ma mantiene il placeholder ottimistico con `status = 0` finché `get_messages` non lo include,
     * eliminando sia il ritardo della spunta su rete lenta sia il flicker/sparizione temporanea.
     */
    private fun markMessageSentAwaitingSync(tempId: String) {
        var groupId = -1
        val nowMono = nowMonotonicMs()
        synchronized(pendingMessages) {
            val idx = pendingMessages.indexOfFirst { it.tempId == tempId }
            if (idx != -1) {
                val cur = pendingMessages[idx]
                groupId = cur.groupId
                pendingMessages[idx] = cur.copy(
                    deliveryState = STATE_SENT_AWAITING_SYNC,
                    sentAtMonotonicMs = nowMono
                )
            }
        }
        sendingMessageIds.remove(tempId)
        val currentBackend = storage
        if (currentBackend is InMemoryOutboxBackend) {
            currentBackend.deleteByTempId(tempId)
        } else {
            pendingScope.launch {
                currentBackend.deleteByTempId(tempId)
            }
        }
        if (groupId != -1) {
            notifyQueueUpdated(groupId)
        }
    }

    /**
     * Riconcilia i placeholder `STATE_SENT_AWAITING_SYNC` con la lista reale scaricata da `get_messages`.
     * Se il messaggio inviato era un file/media, copia direttamente il file locale già pronto in
     * `CryptionChat_Files/{fileId}_{fileName}` evitando il ri-download del proprio allegato!
     */
    fun reconcileWithServerMessages(
        context: Context?,
        groupId: Int,
        serverMessages: List<Message>,
        fetchStartedMonotonicMs: Long
    ) {
        val nowMono = nowMonotonicMs()
        val toCleanupFiles = mutableListOf<Pair<PendingMessage, Message?>>()

        synchronized(pendingMessages) {
            val iterator = pendingMessages.iterator()
            while (iterator.hasNext()) {
                val pm = iterator.next()
                if (pm.deliveryState != STATE_SENT_AWAITING_SYNC) continue

                if (pm.groupId != groupId) {
                    if ((nowMono - pm.sentAtMonotonicMs) >= SENT_AWAITING_SYNC_TTL_MS) {
                        toCleanupFiles.add(pm to null)
                        iterator.remove()
                    }
                    continue
                }

                val matchedServerMsg = serverMessages.lastOrNull { sm ->
                    (!sm.clientMsgId.isNullOrBlank() && sm.clientMsgId == pm.tempId) ||
                        (sm.userId == pm.userId &&
                            pm.encryptedMessage.isNotBlank() &&
                            sm.message == pm.encryptedMessage)
                }
                val isCoveredByFetch = pm.sentAtMonotonicMs in 1..fetchStartedMonotonicMs
                val isExpired = (nowMono - pm.sentAtMonotonicMs) >= SENT_AWAITING_SYNC_TTL_MS

                if (matchedServerMsg != null || isCoveredByFetch || isExpired) {
                    toCleanupFiles.add(pm to matchedServerMsg)
                    iterator.remove()
                }
            }
        }

        if (toCleanupFiles.isNotEmpty() && context != null) {
            val appCtx = context.applicationContext
            pendingScope.launch {
                for ((pm, serverMsg) in toCleanupFiles) {
                    val stagedPath = pm.fileLocalPath
                    if (!pm.isTextOnly && !stagedPath.isNullOrBlank() && !stagedPath.startsWith("content://")) {
                        val stagedFile = File(stagedPath)
                        if (stagedFile.exists() && serverMsg?.fileId != null && !pm.isViewOnce) {
                            try {
                                val targetLocal = FileUtils.getLocalFile(appCtx, serverMsg)
                                if (!targetLocal.exists() || targetLocal.length() == 0L) {
                                    stagedFile.copyTo(targetLocal, overwrite = true)
                                }
                            } catch (_: Exception) {
                            }
                        }
                        deleteStagedUploadIfOwned(appCtx, stagedPath)
                    }
                }
            }
        }
    }

    fun removeMessage(tempId: String, deleteStagedFile: Boolean = false) {
        var removedItem: PendingMessage? = null
        synchronized(pendingMessages) {
            val idx = pendingMessages.indexOfFirst { it.tempId == tempId }
            if (idx != -1) {
                removedItem = pendingMessages.removeAt(idx)
            }
        }
        sendingMessageIds.remove(tempId)

        val currentBackend = storage
        if (currentBackend is InMemoryOutboxBackend) {
            currentBackend.deleteByTempId(tempId)
        } else {
            pendingScope.launch {
                currentBackend.deleteByTempId(tempId)
                if (deleteStagedFile) {
                    val ctx = appContext
                    val path = removedItem?.fileLocalPath
                    if (ctx != null && !path.isNullOrBlank()) {
                        deleteStagedUploadIfOwned(ctx, path)
                    }
                }
            }
        }
        removedItem?.let { notifyQueueUpdated(it.groupId) }
    }

    fun clearMessagesForGroup(context: Context?, groupId: Int) {
        val removed = mutableListOf<PendingMessage>()
        synchronized(pendingMessages) {
            val iter = pendingMessages.iterator()
            while (iter.hasNext()) {
                val item = iter.next()
                if (item.groupId == groupId) {
                    removed.add(item)
                    iter.remove()
                }
            }
        }
        scheduledRetryJobs.remove(groupId)?.cancel()
        groupFailureCounts.remove(groupId)
        groupRetryAfterMs.remove(groupId)
        blockedTofuGroups.remove(groupId)
        val currentBackend = storage
        if (currentBackend is InMemoryOutboxBackend) {
            currentBackend.deleteByGroupId(groupId)
        } else {
            pendingScope.launch {
                currentBackend.deleteByGroupId(groupId)
                val appCtx = context?.applicationContext ?: appContext
                if (appCtx != null) {
                    removed.forEach { pm ->
                        if (!pm.isTextOnly && !pm.fileLocalPath.isNullOrBlank()) {
                            deleteStagedUploadIfOwned(appCtx, pm.fileLocalPath)
                        }
                    }
                }
            }
        }
        notifyQueueUpdated(groupId)
    }

    fun clearAllInMemoryAndCancel() {
        scheduledRetryJobs.values.forEach { it.cancel() }
        scheduledRetryJobs.clear()
        sendingMessageIds.clear()
        activeGroupWorkers.clear()
        groupFailureCounts.clear()
        groupRetryAfterMs.clear()
        blockedTofuGroups.clear()
        synchronized(pendingMessages) {
            pendingMessages.clear()
        }
    }

    fun wipeAll(context: Context) {
        clearAllInMemoryAndCancel()
        try {
            storage.clearAll()
        } catch (_: Exception) {
        }
        try {
            val dir = BackgroundUploadManager.getPendingUploadsDir(context.applicationContext)
            if (dir.exists()) {
                dir.listFiles()?.forEach { PanicHelper.secureDelete(it) }
                dir.delete()
            }
        } catch (_: Exception) {
        }
    }

    private fun deleteStagedUploadIfOwned(context: Context, path: String) {
        try {
            if (path.startsWith("content://")) return
            val file = File(path)
            val pendingDir = BackgroundUploadManager.getPendingUploadsDir(context).canonicalPath
            val cacheDir = context.cacheDir.canonicalPath
            val canonical = file.canonicalPath
            if (file.exists() && (canonical.startsWith(pendingDir) || canonical.startsWith(cacheDir))) {
                PanicHelper.secureDelete(file)
            }
        } catch (_: Exception) {
        }
    }

    fun hasPendingTextMessages(groupId: Int? = null): Boolean {
        synchronized(pendingMessages) {
            return pendingMessages.any {
                it.deliveryState == STATE_QUEUED &&
                    it.isTextOnly &&
                    (groupId == null || it.groupId == groupId)
            }
        }
    }

    fun hasUnsentMessages(groupId: Int? = null): Boolean {
        synchronized(pendingMessages) {
            return pendingMessages.any {
                it.deliveryState == STATE_QUEUED &&
                    (groupId == null || it.groupId == groupId)
            }
        }
    }

    fun getPendingMessageByTempId(tempId: String): PendingMessage? {
        synchronized(pendingMessages) {
            return pendingMessages.firstOrNull { it.tempId == tempId }
        }
    }

    fun clearNonTextMessagesForGroup(groupId: Int) {
        synchronized(pendingMessages) {
            pendingMessages.removeAll { it.groupId == groupId && !it.isTextOnly }
        }
        notifyQueueUpdated(groupId)
    }

    fun getLatestPendingPreviewForGroup(context: Context?, groupId: Int): PendingGroupPreview? {
        synchronized(pendingMessages) {
            val groupItems = pendingMessages.filter { it.groupId == groupId }
            if (groupItems.isEmpty()) return null
            val last = groupItems.last()
            val queuedCount = groupItems.count { it.deliveryState == STATE_QUEUED }
            val label = when {
                last.isViewOnce -> context?.getString(R.string.msg_ephemeral_label) ?: "Messaggio effimero"
                !last.isTextOnly -> {
                    val mediaLabel = when {
                        last.messageType == "image" -> context?.getString(R.string.media_photo_label) ?: "📷 Foto"
                        last.messageType == "audio" -> context?.getString(R.string.media_voice_label) ?: "🎵 Audio"
                        last.fileMimeType?.startsWith("video/") == true -> context?.getString(R.string.media_video_label) ?: "🎥 Video"
                        !last.fileName.isNullOrBlank() -> "📎 ${last.fileName}"
                        else -> context?.getString(R.string.media_file_label) ?: "📎 File"
                    }
                    if (last.plainText.isNotBlank()) "$mediaLabel: ${last.plainText}" else mediaLabel
                }
                last.plainText.contains("[REQ_LOC]") -> context?.getString(R.string.chat_location_request_preview) ?: "📍 Posizione richiesta"
                last.plainText.contains("https://maps.google.com/?q=") -> context?.getString(R.string.chat_location_shared_preview) ?: "📍 Posizione condivisa"
                else -> last.plainText
            }
            return PendingGroupPreview(
                previewText = label,
                timestamp = last.timestamp,
                pendingCount = queuedCount,
                isSentAwaitingSync = (queuedCount == 0)
            )
        }
    }

    /**
     * Converte i messaggi pendenti (in coda o appena inviati in attesa di sync) in oggetti Message per l'Adapter.
     */
    fun getPendingMessagesAsMessages(currentGroupId: Int): List<Message> {
        synchronized(pendingMessages) {
            return pendingMessages
                .filter { it.groupId == currentGroupId }
                .map { pm ->
                    Message(
                        id = -1,
                        tempId = pm.tempId,
                        username = pm.username,
                        message = pm.plainText,
                        timestamp = pm.timestamp,
                        isEdited = false,
                        status = if (pm.deliveryState == STATE_SENT_AWAITING_SYNC) 0 else -1,
                        userId = pm.userId,
                        replyToMessageId = pm.replyToMessageId,
                        replyToUsername = pm.replyToUsername,
                        replyToMessageContent = pm.replyToContent,
                        replyToMessageType = "text",
                        replyToIsViewOnce = false,
                        profilePictureUrl = null,
                        messageType = pm.messageType,
                        fileId = null,
                        fileUrl = pm.fileLocalPath,
                        fileName = pm.fileName,
                        fileMimeType = pm.fileMimeType,
                        fileSize = pm.fileSize,
                        audioDuration = pm.audioDuration,
                        reactions = null,
                        isViewOnce = pm.isViewOnce
                    )
                }
        }
    }

    fun isNetworkCurrentlyConnected(context: Context? = appContext): Boolean {
        val ctx = context ?: return true
        return try {
            val cm = ctx.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return true
            val caps = cm.getNetworkCapabilities(cm.activeNetwork)
            caps != null && caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
        } catch (_: Throwable) {
            true
        }
    }

    private fun pickNextMessageForGroup(groupId: Int, nowMonoMs: Long, forceRetry: Boolean): PendingMessage? {
        synchronized(pendingMessages) {
            val retryAfter = groupRetryAfterMs[groupId] ?: 0L
            if (!forceRetry && retryAfter > nowMonoMs) {
                return null
            }
            val firstQueued = pendingMessages.firstOrNull {
                it.groupId == groupId && it.deliveryState == STATE_QUEUED
            } ?: return null

            // Preserva rigorosamente FIFO: se il primo messaggio in coda sta ancora copiando/comprimendo il media, attendi
            if (!firstQueued.isTextOnly && !firstQueued.isMediaPrepared) {
                return null
            }
            if (sendingMessageIds.contains(firstQueued.tempId)) {
                return null
            }
            sendingMessageIds.add(firstQueued.tempId)
            return firstQueued
        }
    }

    private fun generateRandomHex(numBytes: Int): String {
        val bytes = ByteArray(numBytes)
        secureRandom.nextBytes(bytes)
        return bytes.joinToString("") { "%02x".format(it) }
    }

    private fun resolvePrivatePeerIdLocal(prefs: android.content.SharedPreferences, item: PendingMessage): Int {
        var peerId = prefs.getInt("private_peer_uid_${item.groupId}", -1)
        if (peerId <= 0) {
            peerId = LocalChatMetaCache.loadMembers(prefs, item.groupId)
                .firstOrNull { it.userId != item.userId }?.userId ?: -1
        }
        return peerId
    }

    private fun isQueuedCiphertextStale(appCtx: Context, prefs: android.content.SharedPreferences, item: PendingMessage): Boolean {
        if (item.encryptedMessage.isBlank() || item.e2eeVersion < 2) return false
        return if (item.isPrivateChat) {
            if (!item.encryptedMessage.startsWith(DoubleRatchetHelper.DR_PREFIX)) return false
            val peerId = resolvePrivatePeerIdLocal(prefs, item)
            if (peerId <= 0) return false
            val msgSid = DoubleRatchetHelper.extractSessionId(item.encryptedMessage) ?: return false
            val candidateKeys = buildList {
                if (!item.expectedDevices.isNullOrBlank()) {
                    for (pair in item.expectedDevices.split(",")) {
                        val parts = pair.trim().split(":")
                        val uid = parts.getOrNull(0)?.toIntOrNull() ?: continue
                        val dev = parts.getOrNull(1)?.toIntOrNull() ?: 1
                        if (uid == peerId) add(DoubleRatchetHelper.pairwiseSessionKey(uid, dev))
                    }
                }
                add(DoubleRatchetHelper.pairwiseSessionKey(peerId, 1))
            }.distinct()
            candidateKeys.none { DoubleRatchetHelper.getSessionMeta(it)?.sessionId == msgSid }
        } else {
            if (!SenderKeyHelper.isSkPayload(item.encryptedMessage)) return false
            val hdr = SenderKeyHelper.parseEnvelopeHeader(item.encryptedMessage) ?: return false
            val myDev = IdentityKeyManager.getMyDeviceNum(appCtx, item.userId)
            val activeChainId = SenderKeyHelper.getMySenderKeyChainId(item.groupId, item.userId, myDev)
            activeChainId == null || activeChainId != hdr.chainId
        }
    }

    private fun buildPayloadToEncrypt(item: PendingMessage, fKeyHex: String?, fIvHex: String?): String {
        return if (item.isTextOnly) {
            item.plainText
        } else {
            val fileLen = item.fileSize ?: item.fileLocalPath?.let { File(it).length() } ?: 0L
            val meta = FileMetadata(
                name = item.fileName ?: "file",
                mime = item.fileMimeType ?: "application/octet-stream",
                size = fileLen,
                duration = item.audioDuration,
                caption = item.plainText.ifBlank { null },
                fileKeyHex = fKeyHex,
                fileIvHex = fIvHex,
                msgType = item.messageType
            )
            gson.toJson(meta)
        }
    }

    private fun ensureItemEncryptedSync(context: Context?, item: PendingMessage, allowV2Recursion: Boolean = true): EncryptOutcome {
        val appCtx = context?.applicationContext ?: appContext ?: return EncryptOutcome.TransientFailure
        IdentityKeyManager.init(appCtx)
        X3dhHelper.init(appCtx)
        SenderKeyHelper.init(appCtx)
        DoubleRatchetHelper.init(appCtx)

        val prefs = SecurePrefs.get(appCtx)
        val initialCheck = withGroupCryptoLock(item.groupId) {
            val latest = getPendingMessageByTempId(item.tempId) ?: return@withGroupCryptoLock null to false
            val stale = latest.encryptedMessage.isNotBlank() && isQueuedCiphertextStale(appCtx, prefs, latest)
            latest to stale
        }
        val latestSnapshot = initialCheck.first ?: return EncryptOutcome.TransientFailure
        val wasStale = initialCheck.second

        if (latestSnapshot.encryptedMessage.isNotBlank() && !wasStale) {
            return EncryptOutcome.Ready(latestSnapshot)
        }

        val effectiveE2eeVer = maxOf(latestSnapshot.e2eeVersion, prefs.getInt("e2ee_version_${latestSnapshot.groupId}", 1))

        if (effectiveE2eeVer >= 2) {
            val fKeyHex = if (!latestSnapshot.isTextOnly) (latestSnapshot.fileKeyHex ?: generateRandomHex(32)) else null
            val fIvHex = if (!latestSnapshot.isTextOnly) (latestSnapshot.fileIvHex ?: generateRandomHex(16)) else null
            val payloadToEncrypt = buildPayloadToEncrypt(latestSnapshot, fKeyHex, fIvHex)

            if (latestSnapshot.isPrivateChat) {
                var peerId = resolvePrivatePeerIdLocal(prefs, latestSnapshot)
                if (peerId <= 0) {
                    // HTTP call OUTSIDE groupCryptoLock
                    try {
                        val resp = ApiClient.instance.getGroupMembers(groupId = latestSnapshot.groupId).execute()
                        if (resp.isSuccessful) {
                            val members = resp.body()?.data.orEmpty()
                            if (members.isNotEmpty()) {
                                LocalChatMetaCache.saveMembers(prefs, latestSnapshot.groupId, members)
                            }
                            peerId = members.firstOrNull { it.userId != latestSnapshot.userId }?.userId ?: -1
                        }
                    } catch (_: Exception) {
                    }
                }
                if (peerId <= 0) return EncryptOutcome.TransientFailure
                prefs.edit().putInt("private_peer_uid_${latestSnapshot.groupId}", peerId).apply()

                if (IdentityKeyManager.getTrustedIdentity(appCtx, peerId)?.trustState == TrustedIdentityEntity.STATE_KEY_CHANGED) {
                    broadcastTofuKeyChanged(appCtx, peerId)
                    return EncryptOutcome.BlockedByTofu
                }

                // Multi-device 1:1 fan-out OUTSIDE groupCryptoLock
                E2eeSessionOrchestrator.syncDistributionsDetailed(appCtx, latestSnapshot.userId, 0)
                val fanOut = E2eeSessionOrchestrator.encryptPrivateFanOutSync(
                    context = appCtx,
                    myUserId = latestSnapshot.userId,
                    peerUserId = peerId,
                    plaintext = payloadToEncrypt
                )
                if (fanOut.blockedPeers.isNotEmpty()) {
                    broadcastTofuKeyChanged(appCtx, fanOut.blockedPeers.first())
                    return EncryptOutcome.BlockedByTofu
                }
                if (!fanOut.ready) {
                    return EncryptOutcome.TransientFailure
                }

                return withGroupCryptoLock(latestSnapshot.groupId) {
                    val latest = getPendingMessageByTempId(latestSnapshot.tempId) ?: return@withGroupCryptoLock EncryptOutcome.TransientFailure
                    val staleNow = latest.encryptedMessage.isNotBlank() && isQueuedCiphertextStale(appCtx, prefs, latest)
                    if (latest.encryptedMessage.isNotBlank() && !staleNow) {
                        return@withGroupCryptoLock EncryptOutcome.Ready(latest)
                    }
                    markMessageEncrypted(
                        tempId = latest.tempId,
                        encryptedMessage = fanOut.primaryEnvelope,
                        fileKeyHex = fKeyHex,
                        fileIvHex = fIvHex,
                        e2eeVersion = 2,
                        envelopesJson = fanOut.envelopesJson,
                        expectedDevices = fanOut.expectedDevices
                    )
                    val updated = getPendingMessageByTempId(latest.tempId) ?: latest.copy(
                        encryptedMessage = fanOut.primaryEnvelope,
                        fileKeyHex = fKeyHex,
                        fileIvHex = fIvHex,
                        e2eeVersion = 2,
                        envelopesJson = fanOut.envelopesJson,
                        expectedDevices = fanOut.expectedDevices
                    )
                    EncryptOutcome.Ready(updated)
                }
            } else {
                var members = LocalChatMetaCache.loadMembers(prefs, latestSnapshot.groupId)
                val epoch = prefs.getInt("membership_epoch_${latestSnapshot.groupId}", 1).coerceAtLeast(1)

                // Network negotiation OUTSIDE groupCryptoLock
                if (!E2eeSessionOrchestrator.canEncryptGroupLocallyFast(
                        context = appCtx,
                        myUserId = latestSnapshot.userId,
                        groupId = latestSnapshot.groupId,
                        members = members,
                        membershipEpoch = epoch
                    )
                ) {
                    if (members.isEmpty()) {
                        try {
                            val resp = ApiClient.instance.getGroupMembers(groupId = latestSnapshot.groupId).execute()
                            if (resp.isSuccessful) {
                                members = resp.body()?.data.orEmpty()
                                if (members.isNotEmpty()) {
                                    LocalChatMetaCache.saveMembers(prefs, latestSnapshot.groupId, members)
                                }
                            }
                        } catch (_: Exception) {
                        }
                    }
                    if (members.isEmpty()) return EncryptOutcome.TransientFailure

                    E2eeSessionOrchestrator.syncDistributionsDetailed(appCtx, latestSnapshot.userId, latestSnapshot.groupId)
                    val grpRes = E2eeSessionOrchestrator.ensureGroupSenderKeyDistributedSync(
                        context = appCtx,
                        myUserId = latestSnapshot.userId,
                        groupId = latestSnapshot.groupId,
                        members = members,
                        membershipEpoch = epoch
                    )
                    if (grpRes.blockedPeers.isNotEmpty()) {
                        broadcastTofuKeyChanged(appCtx, grpRes.blockedPeers.first())
                        return EncryptOutcome.BlockedByTofu
                    }
                    if (!grpRes.ready) {
                        return EncryptOutcome.TransientFailure
                    }
                }

                return withGroupCryptoLock(latestSnapshot.groupId) {
                    val latest = getPendingMessageByTempId(latestSnapshot.tempId) ?: return@withGroupCryptoLock EncryptOutcome.TransientFailure
                    val staleNow = latest.encryptedMessage.isNotBlank() && isQueuedCiphertextStale(appCtx, prefs, latest)
                    if (latest.encryptedMessage.isNotBlank() && !staleNow) {
                        return@withGroupCryptoLock EncryptOutcome.Ready(latest)
                    }
                    val myDev = IdentityKeyManager.getMyDeviceNum(appCtx, latest.userId)
                    val encrypted = SenderKeyHelper.encryptGroupMessage(
                        latest.groupId,
                        latest.userId,
                        payloadToEncrypt,
                        myDev
                    ) ?: return@withGroupCryptoLock EncryptOutcome.TransientFailure

                    markMessageEncrypted(latest.tempId, encrypted, fKeyHex, fIvHex, 2)
                    val updated = getPendingMessageByTempId(latest.tempId) ?: latest.copy(
                        encryptedMessage = encrypted,
                        fileKeyHex = fKeyHex,
                        fileIvHex = fIvHex,
                        e2eeVersion = 2
                    )
                    EncryptOutcome.Ready(updated)
                }
            }
        } else {
            val isZk = prefs.getBoolean("is_zk_${latestSnapshot.groupId}", false)
            var key = if (isZk) prefs.getString("zk_key_${latestSnapshot.groupId}", null) else prefs.getString("key_${latestSnapshot.groupId}", null)
            var iv = if (isZk) prefs.getString("zk_iv_${latestSnapshot.groupId}", null) else prefs.getString("iv_${latestSnapshot.groupId}", null)

            if (key.isNullOrBlank() || iv.isNullOrBlank()) {
                try {
                    val resp = ApiClient.instance.getMessages(
                        groupId = latestSnapshot.groupId,
                        userId = latestSnapshot.userId,
                        cacheBuster = System.currentTimeMillis()
                    ).execute()
                    val data = if (resp.isSuccessful && resp.body()?.status == "success") resp.body()?.data else null
                    if (data != null) {
                        prefs.edit()
                            .putInt("e2ee_version_${latestSnapshot.groupId}", data.e2eeVersion)
                            .putInt("membership_epoch_${latestSnapshot.groupId}", data.membershipEpoch)
                            .apply {
                                if (!data.encryptionKey.isNullOrBlank() && !data.encryptionIv.isNullOrBlank()) {
                                    putString("key_${latestSnapshot.groupId}", data.encryptionKey)
                                    putString("iv_${latestSnapshot.groupId}", data.encryptionIv)
                                }
                            }
                            .commit()
                        if (data.e2eeVersion >= 2 && allowV2Recursion) {
                            return ensureItemEncryptedSync(appCtx, latestSnapshot.copy(e2eeVersion = data.e2eeVersion), allowV2Recursion = false)
                        }
                        key = data.encryptionKey
                        iv = data.encryptionIv
                    }
                } catch (_: Exception) {
                }
            }

            if (key.isNullOrBlank() || iv.isNullOrBlank()) {
                return EncryptOutcome.TransientFailure
            }

            return withGroupCryptoLock(latestSnapshot.groupId) {
                val latest = getPendingMessageByTempId(latestSnapshot.tempId) ?: return@withGroupCryptoLock EncryptOutcome.TransientFailure
                if (latest.encryptedMessage.isNotBlank()) return@withGroupCryptoLock EncryptOutcome.Ready(latest)

                val payloadToEncrypt = if (latest.isTextOnly) {
                    latest.plainText
                } else {
                    val fileLen = latest.fileSize ?: latest.fileLocalPath?.let { File(it).length() } ?: 0L
                    gson.toJson(
                        FileMetadata(
                            name = latest.fileName ?: "file",
                            mime = latest.fileMimeType ?: "application/octet-stream",
                            size = fileLen,
                            duration = latest.audioDuration,
                            caption = latest.plainText.ifBlank { null }
                        )
                    )
                }

                val encrypted = EncryptionHelper.encrypt(payloadToEncrypt, key, iv)
                    ?: return@withGroupCryptoLock EncryptOutcome.TransientFailure

                val fKey = if (!latest.isTextOnly) key else null
                val fIv = if (!latest.isTextOnly) iv else null
                markMessageEncrypted(latest.tempId, encrypted, fKey, fIv, 1)
                val updated = getPendingMessageByTempId(latest.tempId) ?: latest.copy(
                    encryptedMessage = encrypted,
                    fileKeyHex = fKey,
                    fileIvHex = fIv,
                    e2eeVersion = 1
                )
                EncryptOutcome.Ready(updated)
            }
        }
    }

    private fun executeSendTextWithFastSocketRecovery(context: Context?, msg: PendingMessage): Pair<Boolean, Boolean> {
        val safeReplyId = msg.replyToMessageId?.takeIf { it > 0 }
        var currentMsg = msg
        var conflictRetries = 0
        for (attempt in 1..4) {
            try {
                val response = ApiClient.instance.sendMessage(
                    userId = currentMsg.userId,
                    groupId = currentMsg.groupId,
                    encryptedMessage = currentMsg.encryptedMessage,
                    replyToMessageId = safeReplyId,
                    isViewOnce = currentMsg.isViewOnce,
                    mentionedUsersJson = currentMsg.mentionedUsersJson,
                    envelopesJson = currentMsg.envelopesJson,
                    clientMsgId = currentMsg.tempId,
                    expectedDevices = currentMsg.expectedDevices
                ).execute()
                if (response.isSuccessful && response.body()?.status == "success") {
                    return true to false
                }
                if (response.code() == 409 && currentMsg.isPrivateChat && currentMsg.e2eeVersion >= 2 && conflictRetries < 2) {
                    conflictRetries++
                    clearMessageEncryption(currentMsg.tempId)
                    val reEnc = ensureItemEncryptedSync(context, currentMsg.copy(encryptedMessage = "", envelopesJson = null, expectedDevices = null))
                    when (reEnc) {
                        is EncryptOutcome.Ready -> {
                            currentMsg = reEnc.message
                            continue
                        }
                        is EncryptOutcome.BlockedByTofu -> return false to true
                        is EncryptOutcome.TransientFailure -> return false to false
                    }
                }
                return false to false
            } catch (e: Exception) {
                val isStaleSocketError = (e is SocketException || e is EOFException)
                if (attempt == 1 && isStaleSocketError && isNetworkCurrentlyConnected()) {
                    try { Thread.sleep(120L) } catch (_: InterruptedException) {}
                    continue
                }
                safeLogE("Eccezione durante invio messaggio ${currentMsg.tempId}", e)
                return false to false
            }
        }
        return false to false
    }

    /**
     * Drena la coda da background (es. NotificationService al ritorno della rete) con WakeLock breve e limitato,
     * senza mai lasciare loop o timer attivi se il segnale ricade.
     */
    fun flushFromBackground(context: Context, onFinished: ((Boolean) -> Unit)? = null) {
        init(context)
        if (!hasUnsentMessages() || !isNetworkCurrentlyConnected(context)) {
            onFinished?.invoke(false)
            return
        }
        val pm = context.getSystemService(Context.POWER_SERVICE) as? PowerManager
        val wl = try {
            pm?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "CryptionChat:OutboxFlushWakeLock")?.apply {
                setReferenceCounted(false)
                acquire(20_000L)
            }
        } catch (_: Exception) {
            null
        }
        sendAllPendingMessages(context = context, forceRetry = true) { sentAny ->
            try {
                if (wl?.isHeld == true) wl.release()
            } catch (_: Exception) {
            }
            onFinished?.invoke(sentAny)
        }
    }

    fun sendAllPendingMessages(onFinished: () -> Unit) {
        sendAllPendingMessages(context = appContext, forceRetry = false) { sentAny ->
            if (sentAny) onFinished()
        }
    }

    fun sendAllPendingMessages(
        forceRetry: Boolean = false,
        onFinished: (Boolean) -> Unit
    ) {
        sendAllPendingMessages(context = appContext, forceRetry = forceRetry, onFinished = onFinished)
    }

    fun clearTofuBackoff(groupId: Int) {
        blockedTofuGroups.remove(groupId)
        groupRetryAfterMs.remove(groupId)
    }

    fun sendAllPendingMessages(
        context: Context? = appContext,
        forceRetry: Boolean = false,
        targetGroupId: Int? = null,
        onFinished: ((Boolean) -> Unit)? = null
    ) {
        if (context != null) {
            init(context)
        }
        if (!isNetworkCurrentlyConnected(context)) {
            onFinished?.invoke(false)
            return
        }

        val nowMono = nowMonotonicMs()
        if (forceRetry) {
            if (targetGroupId != null && targetGroupId > 0) {
                if (!blockedTofuGroups.contains(targetGroupId)) {
                    groupRetryAfterMs.remove(targetGroupId)
                    scheduledRetryJobs.remove(targetGroupId)?.cancel()
                }
            } else {
                groupRetryAfterMs.keys.removeIf { !blockedTofuGroups.contains(it) }
                scheduledRetryJobs.entries.removeIf { (gid, job) ->
                    if (!blockedTofuGroups.contains(gid)) {
                        job.cancel()
                        true
                    } else {
                        false
                    }
                }
            }
        }

        val candidateGroups = synchronized(pendingMessages) {
            pendingMessages
                .asSequence()
                .filter { it.deliveryState == STATE_QUEUED && (!it.isTextOnly && it.isMediaPrepared || it.isTextOnly) }
                .filter { !sendingMessageIds.contains(it.tempId) }
                .filter {
                    val isTargetForce = forceRetry && (targetGroupId == null || it.groupId == targetGroupId) && !blockedTofuGroups.contains(it.groupId)
                    isTargetForce || (groupRetryAfterMs[it.groupId] ?: 0L) <= nowMono
                }
                .map { it.groupId }
                .distinct()
                .toList()
        }

        val groupsToProcess = candidateGroups.filter { activeGroupWorkers.add(it) }
        if (groupsToProcess.isEmpty()) {
            onFinished?.invoke(false)
            return
        }

        pendingScope.launch {
            activeSendCounter.incrementAndGet()
            var anySentSuccessfully = false
            try {
                val results = groupsToProcess.map { gId ->
                    async {
                        var groupSentAny = false
                        var firstIterationForce = forceRetry
                        try {
                            while (isNetworkCurrentlyConnected(context)) {
                                val nextMsg = pickNextMessageForGroup(
                                    groupId = gId,
                                    nowMonoMs = nowMonotonicMs(),
                                    forceRetry = firstIterationForce
                                ) ?: break
                                firstIterationForce = false

                                var sentOk = false
                                var blockedByTofu = false
                                var cancelledByUser = false
                                try {
                                    val encOutcome = ensureItemEncryptedSync(context, nextMsg)
                                    when (encOutcome) {
                                        is EncryptOutcome.BlockedByTofu -> {
                                            blockedByTofu = true
                                        }
                                        is EncryptOutcome.TransientFailure -> {
                                            sentOk = false
                                        }
                                        is EncryptOutcome.Ready -> {
                                            val readyMsg = encOutcome.message
                                            if (readyMsg.isTextOnly) {
                                                val (ok, tofuBlocked) = executeSendTextWithFastSocketRecovery(context, readyMsg)
                                                sentOk = ok
                                                if (tofuBlocked) blockedByTofu = true
                                                if (sentOk) {
                                                    markMessageSentAwaitingSync(readyMsg.tempId)
                                                    groupSentAny = true
                                                    groupFailureCounts.remove(gId)
                                                    groupRetryAfterMs.remove(gId)
                                                    safeLogD("Messaggio ${readyMsg.tempId} inviato con successo.")
                                                }
                                            } else {
                                                val ctx = context ?: appContext
                                                if (ctx != null) {
                                                    when (BackgroundUploadManager.executeQueuedFileUploadSync(ctx, readyMsg)) {
                                                        BackgroundUploadManager.UploadOutcome.SUCCESS -> {
                                                            sentOk = true
                                                            markMessageSentAwaitingSync(readyMsg.tempId)
                                                            groupSentAny = true
                                                            groupFailureCounts.remove(gId)
                                                            groupRetryAfterMs.remove(gId)
                                                            safeLogD("Allegato ${readyMsg.tempId} inviato con successo.")
                                                        }
                                                        BackgroundUploadManager.UploadOutcome.CANCELLED_OR_MISSING -> {
                                                            cancelledByUser = true
                                                        }
                                                        BackgroundUploadManager.UploadOutcome.DEVICES_CHANGED -> {
                                                            clearMessageEncryption(readyMsg.tempId)
                                                            sentOk = false
                                                        }
                                                        BackgroundUploadManager.UploadOutcome.RETRY_LATER -> {
                                                            sentOk = false
                                                        }
                                                    }
                                                }
                                            }
                                        }
                                    }
                                } finally {
                                    sendingMessageIds.remove(nextMsg.tempId)
                                }

                                if (cancelledByUser) {
                                    // L'elemento cancellato è già stato rimosso: prosegui col successivo in coda
                                    continue
                                }

                                if (blockedByTofu) {
                                    // Sicurezza fail-closed: attendi conferma chiave dell'utente senza retry automatici
                                    blockedTofuGroups.add(gId)
                                    groupRetryAfterMs[gId] = nowMonotonicMs() + RETRY_BACKOFF_MAX_MS
                                    break
                                } else if (sentOk) {
                                    blockedTofuGroups.remove(gId)
                                }

                                if (!sentOk) {
                                    val failures = (groupFailureCounts[gId] ?: 0) + 1
                                    groupFailureCounts[gId] = failures
                                    val backoffMs = computeRetryBackoffMs(failures)
                                    groupRetryAfterMs[gId] = nowMonotonicMs() + backoffMs
                                    scheduleAdaptiveRetryIfAppropriate(context, gId, backoffMs, failures)
                                    break
                                }
                            }
                        } finally {
                            activeGroupWorkers.remove(gId)
                        }

                        // Chiude la finestra di race se un nuovo messaggio è diventato pronto proprio durante l'uscita
                        val hasMoreImmediate = isNetworkCurrentlyConnected(context) && synchronized(pendingMessages) {
                            val nowCheck = nowMonotonicMs()
                            (groupRetryAfterMs[gId] ?: 0L) <= nowCheck && pendingMessages.any {
                                it.groupId == gId &&
                                    it.deliveryState == STATE_QUEUED &&
                                    (it.isTextOnly || it.isMediaPrepared) &&
                                    !sendingMessageIds.contains(it.tempId)
                            }
                        }
                        if (hasMoreImmediate) {
                            sendAllPendingMessages(context = context, forceRetry = false, onFinished = onFinished)
                        }
                        groupSentAny
                    }
                }
                anySentSuccessfully = results.awaitAll().any { it }
            } finally {
                activeSendCounter.decrementAndGet()
                if (onFinished != null) {
                    try {
                        withContext(Dispatchers.Main) {
                            onFinished(anySentSuccessfully)
                        }
                    } catch (_: Throwable) {
                        onFinished(anySentSuccessfully)
                    }
                }
            }
        }
    }

    /**
     * Risparmio batteria: programma un retry con backoff esponenziale SOLO se la rete è presente e
     * l'app è in primo piano (oppure al massimo 1 rapido tentativo in background). A schermo spento con
     * segnale assente/degradato non tiene mai timer attivi: sarà il NetworkCallback / ciclo poll a drenare.
     */
    private fun scheduleAdaptiveRetryIfAppropriate(
        context: Context?,
        groupId: Int,
        backoffMs: Long,
        failures: Int
    ) {
        if (!isNetworkCurrentlyConnected(context)) return
        val inForeground = try { AppLifecycleManager.isAppInForeground } catch (_: Throwable) { false }
        if (!inForeground && failures > 1) return

        scheduledRetryJobs.remove(groupId)?.cancel()
        val job = pendingScope.launch {
            delay(backoffMs)
            scheduledRetryJobs.remove(groupId)
            if (hasUnsentMessages(groupId) && isNetworkCurrentlyConnected(context)) {
                sendAllPendingMessages(context = context, forceRetry = false)
            }
        }
        scheduledRetryJobs[groupId] = job
    }

    private fun broadcastTofuKeyChanged(context: Context, peerId: Int) {
        try {
            val intent = Intent(E2eeSessionOrchestrator.ACTION_IDENTITY_KEY_CHANGED).apply {
                putExtra(E2eeSessionOrchestrator.EXTRA_PEER_USER_ID, peerId)
            }
            LocalBroadcastManager.getInstance(context).sendBroadcast(intent)
        } catch (_: Throwable) {
        }
    }

    private fun notifyQueueUpdated(groupId: Int) {
        val ctx = appContext ?: return
        try {
            val intent = Intent(ACTION_PENDING_QUEUE_UPDATED).apply {
                putExtra(EXTRA_GROUP_ID, groupId)
            }
            LocalBroadcastManager.getInstance(ctx).sendBroadcast(intent)
        } catch (_: Throwable) {
        }
    }

    private fun safeLogD(msg: String) {
        try { Log.d(TAG, msg) } catch (_: Throwable) {}
    }

    private fun safeLogE(msg: String, e: Throwable? = null) {
        try {
            if (e != null) Log.e(TAG, msg, e) else Log.e(TAG, msg)
        } catch (_: Throwable) {}
    }
}
