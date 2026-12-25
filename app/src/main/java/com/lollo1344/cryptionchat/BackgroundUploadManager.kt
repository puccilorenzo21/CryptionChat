package com.lollo1344.cryptionchat

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.media.MediaMetadataRetriever
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.widget.Toast
import androidx.core.app.NotificationCompat
import com.google.gson.Gson
import com.otaliastudios.transcoder.Transcoder
import com.otaliastudios.transcoder.TranscoderListener
import com.otaliastudios.transcoder.strategy.DefaultAudioStrategy
import com.otaliastudios.transcoder.strategy.DefaultVideoStrategy
import id.zelory.compressor.Compressor
import kotlinx.coroutines.*
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.MultipartBody
import okhttp3.RequestBody.Companion.toRequestBody
import retrofit2.Call
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.security.SecureRandom
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

object BackgroundUploadManager {

    private const val TAG = "BackgroundUpload"
    private const val CHANNEL_ID = "file_upload_channel"
    private const val PENDING_UPLOADS_FOLDER = "pending_uploads"
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val gson = Gson()

    enum class UploadOutcome {
        SUCCESS,
        RETRY_LATER,
        DEVICES_CHANGED,
        CANCELLED_OR_MISSING
    }

    data class UploadProgressState(val text: String, val progress: Int)

    data class UploadMetadata(
        val userId: Int,
        val groupId: Int,
        val username: String,
        val groupName: String,
        val isPrivateChat: Boolean
    )

    val activeUploads = ConcurrentHashMap<String, UploadProgressState>()
    val uploadMetadataMap = ConcurrentHashMap<String, UploadMetadata>()
    val activeJobs = ConcurrentHashMap<String, Job>()
    val activeCalls = ConcurrentHashMap<String, Call<*>>()
    private val cancelledTempIds = ConcurrentHashMap.newKeySet<String>()

    private val lastNotificationUpdateTimes = ConcurrentHashMap<String, Long>()
    private val lastNotificationTexts = ConcurrentHashMap<String, String>()

    private val uploadingUris = ConcurrentHashMap.newKeySet<String>()
    private val secureRandom = SecureRandom()

    fun getPendingUploadsDir(context: Context): File {
        return File(context.filesDir, PENDING_UPLOADS_FOLDER).apply {
            if (!exists()) mkdirs()
        }
    }

    fun isUploadInFlight(tempId: String?): Boolean {
        if (tempId.isNullOrBlank()) return false
        return activeUploads.containsKey(tempId) || activeCalls.containsKey(tempId)
    }

    private fun generateRandomHex(numBytes: Int): String {
        val bytes = ByteArray(numBytes)
        secureRandom.nextBytes(bytes)
        return bytes.joinToString("") { "%02x".format(it) }
    }

    @Volatile
    private var progressListener: ((String, String, Int) -> Unit)? = null

    fun setProgressListener(listener: ((String, String, Int) -> Unit)?) {
        this.progressListener = listener
        if (listener != null) {
            activeUploads.forEach { (tempId, state) ->
                listener.invoke(tempId, state.text, state.progress)
            }
        }
    }

    /**
     * Annulla l'upload in corso o in coda: chiude eventuale socket attivo, ferma la coroutine,
     * elimina in sicurezza il file locale in `pending_uploads` e rimuove il messaggio dalla coda.
     */
    fun cancelUpload(context: Context, tempId: String) {
        Log.i(TAG, "Richiesta annullamento upload per tempId=$tempId")
        cancelledTempIds.add(tempId)
        activeCalls.remove(tempId)?.cancel()
        activeJobs.remove(tempId)?.cancel()
        PendingMessageManager.removeMessage(tempId, deleteStagedFile = true)
        notifyFinished(context, tempId, "Allegato", false)
    }

    fun cancelAllUploads(context: Context) {
        activeCalls.values.forEach { try { it.cancel() } catch (_: Exception) {} }
        activeCalls.clear()
        activeJobs.values.forEach { try { it.cancel() } catch (_: Exception) {} }
        activeJobs.clear()
        val ids = activeUploads.keys.toList()
        activeUploads.clear()
        uploadMetadataMap.clear()
        uploadingUris.clear()
        cancelledTempIds.clear()
        lastNotificationUpdateTimes.clear()
        lastNotificationTexts.clear()
        try {
            val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
            ids.forEach { nm?.cancel(it.hashCode()) }
        } catch (_: Exception) {
        }
    }

    private fun notifyProgress(context: Context, tempId: String, text: String, progress: Int, fileName: String) {
        activeUploads[tempId] = UploadProgressState(text, progress)

        Handler(Looper.getMainLooper()).post {
            progressListener?.invoke(tempId, text, progress)
        }

        val now = System.currentTimeMillis()
        val lastUpdate = lastNotificationUpdateTimes[tempId] ?: 0L
        val lastText = lastNotificationTexts[tempId]
        val isTextChanged = lastText != text

        if (progress == 0 || progress == 100 || isTextChanged || (now - lastUpdate) >= 800L) {
            lastNotificationUpdateTimes[tempId] = now
            lastNotificationTexts[tempId] = text

            val meta = uploadMetadataMap[tempId]
            if (meta != null) {
                updateSystemProgressNotification(
                    context, tempId, fileName, text, progress,
                    meta.userId, meta.groupId, meta.username, meta.groupName, meta.isPrivateChat
                )
            }
        }
    }

    private fun notifyFinished(context: Context, tempId: String, fileName: String, isSuccess: Boolean) {
        activeUploads.remove(tempId)
        uploadMetadataMap.remove(tempId)
        activeJobs.remove(tempId)
        activeCalls.remove(tempId)
        lastNotificationUpdateTimes.remove(tempId)
        lastNotificationTexts.remove(tempId)

        Handler(Looper.getMainLooper()).post {
            progressListener?.invoke(tempId, "", -1)
        }
        dismissSystemProgressNotification(context, tempId, fileName, isSuccess)
    }

    private fun inferQuickFileName(context: Context, uri: Uri, mimeType: String): String {
        if (uri.scheme == "file") {
            val name = File(uri.path ?: "").name
            if (name.isNotBlank()) return name
        }
        return when {
            mimeType == "image/webp" -> "sticker.webp"
            mimeType.startsWith("image/") -> "photo.jpg"
            mimeType.startsWith("audio/") -> "voice.m4a"
            mimeType.startsWith("video/") -> "video.mp4"
            else -> context.getString(R.string.upload_default_attachment_name)
        }
    }

    fun startUpload(
        context: Context,
        uri: Uri,
        mimeType: String,
        caption: String?,
        userId: Int,
        groupId: Int,
        username: String,
        groupName: String,
        isPrivateChat: Boolean,
        replyToId: Int?,
        isViewOnce: Boolean,
        mentionedUsersJson: String?,
        currentGroupKey: String,
        currentGroupIv: String,
        onLocalMessageCreated: () -> Unit,
        isE2eeV2: Boolean = false,
        metadataEncryptor: ((String) -> String?)? = null,
        skipCompression: Boolean = false,
        replyToUsername: String? = null,
        replyToContent: String? = null
    ) {
        val appCtx = context.applicationContext
        PendingMessageManager.init(appCtx)

        val uriString = uri.toString()
        if (!uploadingUris.add(uriString)) {
            Log.w(TAG, "Preparazione per questo file già in corso, salto duplicato: $uriString")
            return
        }

        val tempId = UUID.randomUUID().toString()
        cancelledTempIds.remove(tempId)
        uploadMetadataMap[tempId] = UploadMetadata(userId, groupId, username, groupName, isPrivateChat)

        val typeStr = when {
            mimeType.startsWith("image/") -> "image"
            mimeType.startsWith("audio/") -> "audio"
            else -> "file"
        }

        val prefs = SecurePrefs.get(appCtx)
        val serverKey = prefs.getString("key_$groupId", null)
        val isV2Upload = isE2eeV2 ||
            metadataEncryptor != null ||
            prefs.getInt("e2ee_version_$groupId", 1) >= 2 ||
            currentGroupKey.isBlank() ||
            (!serverKey.isNullOrEmpty() && currentGroupKey != serverKey) ||
            DoubleRatchetHelper.hasActiveSession(currentGroupKey)

        val sdf = SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.getDefault()).apply {
            timeZone = TimeZone.getTimeZone("UTC")
        }
        val currentUtcTimestamp = sdf.format(Date())
        val initialName = inferQuickFileName(appCtx, uri, mimeType)
        val initialPath = if (uri.scheme == "file") uri.path else uriString
        val initialSize = if (uri.scheme == "file") uri.path?.let { File(it).length().takeIf { len -> len > 0L } } else null
        val safeReplyId = replyToId?.takeIf { it > 0 }

        // 1. INSERIMENTO OTTIMISTICO IMMEDIATO (<16ms): la bolla compare subito in chat con l'anteprima locale!
        val optimisticPending = PendingMessage(
            tempId = tempId,
            userId = userId,
            groupId = groupId,
            encryptedMessage = "",
            replyToMessageId = safeReplyId,
            isViewOnce = isViewOnce,
            mentionedUsersJson = mentionedUsersJson,
            plainText = caption ?: "",
            username = username,
            timestamp = currentUtcTimestamp,
            replyToUsername = replyToUsername,
            replyToContent = replyToContent,
            isTextOnly = false,
            messageType = typeStr,
            fileLocalPath = initialPath,
            fileName = initialName,
            fileSize = initialSize,
            audioDuration = null,
            fileMimeType = mimeType,
            isMediaPrepared = false,
            isPrivateChat = isPrivateChat,
            groupName = groupName,
            e2eeVersion = if (isV2Upload) 2 else 1
        )
        PendingMessageManager.addMessage(optimisticPending)
        onLocalMessageCreated()

        // 2. PREPARAZIONE LOCALE E STAGING PERSISTENTE IN `filesDir/pending_uploads` (100% OFFLINE, ZERO RETE)
        val prepJob = scope.launch {
            var compressedVideoFile: File? = null
            var tempCopiedFile: File? = null
            var fileName = initialName

            try {
                val fileDetails = FileUtils.getFileDetails(appCtx, uri)
                if (fileDetails != null && fileDetails.name.isNotBlank()) {
                    fileName = fileDetails.name
                }

                if (cancelledTempIds.contains(tempId)) return@launch

                val isOnlineAtStart = PendingMessageManager.isNetworkCurrentlyConnected(appCtx)
                if (isOnlineAtStart || mimeType.startsWith("video/")) {
                    notifyProgress(appCtx, tempId, appCtx.getString(R.string.upload_preparing_file), 0, fileName)
                }

                var fileToProcess = FileUtils.getFileFromUri(appCtx, uri)
                    ?: throw IOException(appCtx.getString(R.string.upload_temp_file_error))
                tempCopiedFile = fileToProcess
                var audioDuration: Int? = null

                val processedFile: File
                if (mimeType.startsWith("video/") && !skipCompression) {
                    notifyProgress(appCtx, tempId, appCtx.getString(R.string.upload_compressing_video), 0, fileName)
                    compressedVideoFile = File(appCtx.cacheDir, "vid_${System.currentTimeMillis()}.mp4")
                    try {
                        withTimeout(45_000L) {
                            compressVideo(appCtx, fileToProcess, compressedVideoFile!!) { progress ->
                                val progressPercent = (progress * 100).toInt().coerceIn(0, 100)
                                notifyProgress(appCtx, tempId, appCtx.getString(R.string.upload_compressing_video), progressPercent, fileName)
                            }
                        }
                    } catch (e: TimeoutCancellationException) {
                        Log.w(TAG, "Compressione video oltre 45s: uso file originale.")
                    } catch (e: CancellationException) {
                        throw e
                    } catch (e: Exception) {
                        Log.e(TAG, "Errore compressione video (${e.message}): uso file originale.")
                    }

                    processedFile = if (compressedVideoFile != null &&
                        compressedVideoFile!!.exists() &&
                        compressedVideoFile!!.length() > 50 * 1024 &&
                        compressedVideoFile!!.length() < fileToProcess.length()
                    ) {
                        compressedVideoFile!!
                    } else {
                        fileToProcess
                    }
                } else {
                    if (mimeType.startsWith("image/") && !skipCompression && mimeType != "image/gif" && mimeType != "image/webp") {
                        if (isOnlineAtStart) {
                            notifyProgress(appCtx, tempId, appCtx.getString(R.string.upload_processing_image), 20, fileName)
                        }
                        fileToProcess = compressImageSafely(appCtx, fileToProcess)
                    } else if (mimeType.startsWith("audio/")) {
                        val retriever = MediaMetadataRetriever()
                        try {
                            retriever.setDataSource(fileToProcess.absolutePath)
                            audioDuration = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toIntOrNull()
                        } finally {
                            try { retriever.release() } catch (_: Exception) {}
                        }
                    }
                    processedFile = fileToProcess
                }

                if (cancelledTempIds.contains(tempId)) return@launch

                val safeName = fileName.replace("[^a-zA-Z0-9._-]".toRegex(), "_").ifBlank { "attachment" }
                val stagedFile = File(getPendingUploadsDir(appCtx), "queued_${tempId}_$safeName")
                if (processedFile.absolutePath != stagedFile.absolutePath) {
                    processedFile.copyTo(stagedFile, overwrite = true)
                }

                // Tenta cifratura istantanea dei metadati SOLO se le chiavi E2EE sono già calde in locale (zero rete!).
                // Se la sessione è fredda o l'utente è offline, il worker FIFO di PendingMessageManager li cifrerà alla riconnessione.
                val fileKeyHex = if (isV2Upload) generateRandomHex(32) else currentGroupKey.ifBlank { null }
                val fileIvHex = if (isV2Upload) generateRandomHex(16) else currentGroupIv.ifBlank { null }

                val encMetadata = PendingMessageManager.withGroupCryptoLock(groupId) {
                    tryEncryptMetadataFastLocally(
                        appCtx = appCtx,
                        isV2Upload = isV2Upload,
                        isPrivateChat = isPrivateChat,
                        userId = userId,
                        groupId = groupId,
                        fileName = fileName,
                        mimeType = mimeType,
                        fileLength = stagedFile.length(),
                        audioDuration = audioDuration,
                        caption = caption,
                        typeStr = typeStr,
                        fileKeyHex = fileKeyHex,
                        fileIvHex = fileIvHex,
                        currentGroupKey = currentGroupKey,
                        currentGroupIv = currentGroupIv,
                        metadataEncryptor = metadataEncryptor
                    )
                } ?: ""

                if (cancelledTempIds.remove(tempId)) {
                    PanicHelper.secureDelete(stagedFile)
                    PendingMessageManager.removeMessage(tempId, deleteStagedFile = true)
                    return@launch
                }

                val marked = PendingMessageManager.markMediaPrepared(
                    tempId = tempId,
                    fileLocalPath = stagedFile.absolutePath,
                    fileName = fileName,
                    fileSize = stagedFile.length(),
                    audioDuration = audioDuration,
                    fileMimeType = mimeType,
                    messageType = typeStr,
                    encryptedMetadata = encMetadata,
                    fileKeyHex = fileKeyHex,
                    fileIvHex = fileIvHex,
                    e2eeVersion = if (isV2Upload) 2 else 1
                )

                if (!marked) {
                    PanicHelper.secureDelete(stagedFile)
                    return@launch
                }

                if (PendingMessageManager.isNetworkCurrentlyConnected(appCtx)) {
                    PendingMessageManager.sendAllPendingMessages(context = appCtx, forceRetry = true, targetGroupId = groupId)
                } else {
                    // Offline: il file è al sicuro in coda; chiudi la barra di avanzamento senza mostrare errori
                    notifyFinished(appCtx, tempId, fileName, isSuccess = false)
                }
            } catch (e: CancellationException) {
                Log.i(TAG, "Preparazione upload annullata dall'utente.")
                PendingMessageManager.removeMessage(tempId, deleteStagedFile = true)
                notifyFinished(appCtx, tempId, fileName, isSuccess = false)
            } catch (e: Exception) {
                Log.e(TAG, "Impossibile preparare il file locale per la coda d'invio", e)
                PendingMessageManager.removeMessage(tempId, deleteStagedFile = true)
                notifyFinished(appCtx, tempId, fileName, isSuccess = false)
                Handler(Looper.getMainLooper()).post {
                    Toast.makeText(appCtx, appCtx.getString(R.string.upload_error_toast, e.message ?: ""), Toast.LENGTH_SHORT).show()
                }
            } finally {
                uploadingUris.remove(uriString)
                activeJobs.remove(tempId)
                compressedVideoFile?.let { PanicHelper.secureDelete(it) }
                tempCopiedFile?.let {
                    if (it.exists() && it.absolutePath.startsWith(appCtx.cacheDir.absolutePath)) {
                        PanicHelper.secureDelete(it)
                    }
                }
            }
        }

        activeJobs[tempId] = prepJob
    }

    private fun tryEncryptMetadataFastLocally(
        appCtx: Context,
        isV2Upload: Boolean,
        isPrivateChat: Boolean,
        userId: Int,
        groupId: Int,
        fileName: String,
        mimeType: String,
        fileLength: Long,
        audioDuration: Int?,
        caption: String?,
        typeStr: String,
        fileKeyHex: String?,
        fileIvHex: String?,
        currentGroupKey: String,
        currentGroupIv: String,
        metadataEncryptor: ((String) -> String?)?
    ): String? {
        if (isV2Upload) {
            if (fileKeyHex.isNullOrBlank() || fileIvHex.isNullOrBlank()) return null
            val metaJson = gson.toJson(
                FileMetadata(
                    name = fileName,
                    mime = mimeType,
                    size = fileLength,
                    duration = audioDuration,
                    caption = caption?.ifBlank { null },
                    fileKeyHex = fileKeyHex,
                    fileIvHex = fileIvHex,
                    msgType = typeStr
                )
            )
            if (metadataEncryptor != null) {
                return metadataEncryptor.invoke(metaJson)
            }
            val prefs = SecurePrefs.get(appCtx)
            return if (isPrivateChat) {
                // Defer 1:1 v2 encryption to PendingMessageManager so full multi-device fan-out runs cleanly on IO
                null
            } else {
                val members = LocalChatMetaCache.loadMembers(prefs, groupId)
                val epoch = prefs.getInt("membership_epoch_$groupId", 1).coerceAtLeast(1)
                val myDev = IdentityKeyManager.getMyDeviceNum(appCtx, userId)
                if (E2eeSessionOrchestrator.canEncryptGroupLocallyFast(appCtx, userId, groupId, members, epoch)) {
                    SenderKeyHelper.encryptGroupMessage(groupId, userId, metaJson, myDev)
                } else {
                    null
                }
            }
        } else {
            val prefs = SecurePrefs.get(appCtx)
            val isZk = prefs.getBoolean("is_zk_$groupId", false)
            val key = currentGroupKey.ifBlank {
                if (isZk) prefs.getString("zk_key_$groupId", "") ?: "" else prefs.getString("key_$groupId", "") ?: ""
            }
            val iv = currentGroupIv.ifBlank {
                if (isZk) prefs.getString("zk_iv_$groupId", "") ?: "" else prefs.getString("iv_$groupId", "") ?: ""
            }
            if (key.isBlank() || iv.isBlank()) return null
            val metaJson = gson.toJson(
                FileMetadata(
                    name = fileName,
                    mime = mimeType,
                    size = fileLength,
                    duration = audioDuration,
                    caption = caption?.ifBlank { null }
                )
            )
            return EncryptionHelper.encrypt(metaJson, key, iv)
        }
    }

    /**
     * Eseguito dal worker FIFO di [PendingMessageManager] quando la connessione è attiva
     * e `msg.encryptedMessage` (i metadati cifrati del file) è già stato persistito.
     */
    suspend fun executeQueuedFileUploadSync(
        context: Context,
        msg: PendingMessage
    ): UploadOutcome {
        val appCtx = context.applicationContext
        val tempId = msg.tempId

        if (cancelledTempIds.remove(tempId)) {
            PendingMessageManager.removeMessage(tempId, deleteStagedFile = true)
            notifyFinished(appCtx, tempId, msg.fileName ?: "Allegato", isSuccess = false)
            return UploadOutcome.CANCELLED_OR_MISSING
        }

        val localPath = msg.fileLocalPath
        val fileToUpload = if (!localPath.isNullOrBlank() && !localPath.startsWith("content://")) File(localPath) else null
        if (fileToUpload == null || !fileToUpload.exists() || fileToUpload.length() == 0L) {
            PendingMessageManager.removeMessage(tempId, deleteStagedFile = false)
            notifyFinished(appCtx, tempId, msg.fileName ?: "Allegato", isSuccess = false)
            return UploadOutcome.CANCELLED_OR_MISSING
        }

        val fileName = msg.fileName ?: fileToUpload.name
        val mimeType = msg.fileMimeType ?: "application/octet-stream"
        val isV2Upload = msg.e2eeVersion >= 2
        val prefs = SecurePrefs.get(appCtx)
        val isZk = prefs.getBoolean("is_zk_${msg.groupId}", false)
        val fileKeyHex = msg.fileKeyHex?.takeIf { it.isNotBlank() }
            ?: (if (isZk) prefs.getString("zk_key_${msg.groupId}", null) else prefs.getString("key_${msg.groupId}", null))
        val fileIvHex = msg.fileIvHex?.takeIf { it.isNotBlank() }
            ?: (if (isZk) prefs.getString("zk_iv_${msg.groupId}", null) else prefs.getString("iv_${msg.groupId}", null))

        if (fileKeyHex.isNullOrBlank() || fileIvHex.isNullOrBlank() || msg.encryptedMessage.isBlank()) {
            notifyFinished(appCtx, tempId, fileName, isSuccess = false)
            return UploadOutcome.RETRY_LATER
        }

        uploadMetadataMap[tempId] = UploadMetadata(
            userId = msg.userId,
            groupId = msg.groupId,
            username = msg.username,
            groupName = msg.groupName ?: "Chat",
            isPrivateChat = msg.isPrivateChat
        )

        val uploadLabel = if (mimeType.startsWith("video/")) {
            appCtx.getString(R.string.upload_sending_video)
        } else {
            appCtx.getString(R.string.upload_sending_file)
        }
        val wireMessageType = if (isV2Upload) "file" else msg.messageType
        val typeBody = wireMessageType.toRequestBody("text/plain".toMediaTypeOrNull())
        val safeReplyId = msg.replyToMessageId?.takeIf { it > 0 }
        val tempEncFile = File(appCtx.cacheDir, "temp_enc_${tempId}_${System.currentTimeMillis()}.dat")

        return try {
            notifyProgress(appCtx, tempId, uploadLabel, 0, fileName)

            withContext(Dispatchers.IO) {
                FileInputStream(fileToUpload).use { fis ->
                    FileOutputStream(tempEncFile).use { fos ->
                        EncryptionHelper.encryptStream(fis, fos, fileKeyHex, fileIvHex)
                    }
                }
            }

            if (cancelledTempIds.contains(tempId)) {
                throw CancellationException("Upload cancelled")
            }

            val reqFile = ProgressRequestBody(
                file = tempEncFile,
                contentType = "application/octet-stream",
                isCancelled = { cancelledTempIds.contains(tempId) },
                onProgressUpdate = { prog -> notifyProgress(appCtx, tempId, uploadLabel, prog, fileName) }
            )

            val body = MultipartBody.Part.createFormData("encrypted_file", "zk_payload.enc", reqFile)
            val call = ApiClient.instance.sendFile(
                action = "send_file".toRequestBody("text/plain".toMediaTypeOrNull()),
                userId = msg.userId.toString().toRequestBody("text/plain".toMediaTypeOrNull()),
                groupId = msg.groupId.toString().toRequestBody("text/plain".toMediaTypeOrNull()),
                encryptedMetadata = msg.encryptedMessage.toRequestBody("text/plain".toMediaTypeOrNull()),
                encryptedFile = body,
                replyToMessageId = safeReplyId?.toString()?.toRequestBody("text/plain".toMediaTypeOrNull()),
                isViewOnce = msg.isViewOnce.toString().toRequestBody("text/plain".toMediaTypeOrNull()),
                mentionedUsersJson = msg.mentionedUsersJson?.toRequestBody("text/plain".toMediaTypeOrNull()),
                messageType = typeBody,
                envelopesJson = msg.envelopesJson?.toRequestBody("text/plain".toMediaTypeOrNull()),
                clientMsgId = tempId.toRequestBody("text/plain".toMediaTypeOrNull()),
                expectedDevices = msg.expectedDevices?.toRequestBody("text/plain".toMediaTypeOrNull())
            )

            activeCalls[tempId] = call
            val response = withContext(Dispatchers.IO) { call.execute() }

            if (cancelledTempIds.remove(tempId)) {
                PendingMessageManager.removeMessage(tempId, deleteStagedFile = true)
                notifyFinished(appCtx, tempId, fileName, isSuccess = false)
                UploadOutcome.CANCELLED_OR_MISSING
            } else if (response.isSuccessful && response.body()?.status == "success") {
                notifyFinished(appCtx, tempId, fileName, isSuccess = true)
                UploadOutcome.SUCCESS
            } else if (response.code() == 409 && msg.isPrivateChat && isV2Upload) {
                Log.w(TAG, "Upload file HTTP 409 (devices_changed): ricalcolo fan-out per tempId=$tempId")
                notifyFinished(appCtx, tempId, fileName, isSuccess = false)
                UploadOutcome.DEVICES_CHANGED
            } else {
                Log.w(TAG, "Invio file rimandato (risposta server non valida): tempId=$tempId")
                notifyFinished(appCtx, tempId, fileName, isSuccess = false)
                UploadOutcome.RETRY_LATER
            }
        } catch (e: CancellationException) {
            cancelledTempIds.remove(tempId)
            PendingMessageManager.removeMessage(tempId, deleteStagedFile = true)
            notifyFinished(appCtx, tempId, fileName, isSuccess = false)
            UploadOutcome.CANCELLED_OR_MISSING
        } catch (e: Exception) {
            if (cancelledTempIds.remove(tempId)) {
                PendingMessageManager.removeMessage(tempId, deleteStagedFile = true)
                notifyFinished(appCtx, tempId, fileName, isSuccess = false)
                UploadOutcome.CANCELLED_OR_MISSING
            } else {
                Log.w(TAG, "Upload file in pausa (connessione debole/assente), verrà ritentato in automatico: ${e.message}")
                notifyFinished(appCtx, tempId, fileName, isSuccess = false)
                UploadOutcome.RETRY_LATER
            }
        } finally {
            activeCalls.remove(tempId)
            PanicHelper.secureDelete(tempEncFile)
        }
    }

    private fun createNotificationChannel(context: Context) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val notificationManager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            val channel = NotificationChannel(
                CHANNEL_ID,
                context.getString(R.string.upload_channel_name),
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = context.getString(R.string.upload_channel_desc)
                setShowBadge(false)
            }
            notificationManager.createNotificationChannel(channel)
        }
    }

    private fun updateSystemProgressNotification(
        context: Context,
        tempId: String,
        fileName: String,
        text: String,
        progress: Int,
        userId: Int,
        groupId: Int,
        username: String,
        groupName: String,
        isPrivateChat: Boolean
    ) {
        createNotificationChannel(context)
        val notificationManager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val notificationId = tempId.hashCode()

        val chatIntent = Intent(context, ChatActivity::class.java).apply {
            putExtra("GROUP_ID", groupId)
            putExtra("GROUP_NAME", groupName)
            putExtra("USER_ID", userId)
            putExtra("USERNAME", username)
            putExtra("IS_PRIVATE_CHAT", isPrivateChat)
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val pendingIntent = PendingIntent.getActivity(
            context,
            notificationId,
            chatIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val builder = NotificationCompat.Builder(context, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_file_download)
            .setContentTitle(text)
            .setContentText(fileName)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setProgress(100, progress, progress == 0 && text == context.getString(R.string.upload_preparing_file))
            .setContentIntent(pendingIntent)

        notificationManager.notify(notificationId, builder.build())
    }

    private fun dismissSystemProgressNotification(
        context: Context,
        tempId: String,
        fileName: String,
        isSuccess: Boolean
    ) {
        val notificationManager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val notificationId = tempId.hashCode()

        notificationManager.cancel(notificationId)

        if (isSuccess) {
            val builder = NotificationCompat.Builder(context, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_check_circle)
                .setContentTitle(context.getString(R.string.upload_completed_title))
                .setContentText(fileName)
                .setOngoing(false)
                .setAutoCancel(true)
                .setTimeoutAfter(3000)

            notificationManager.notify(notificationId, builder.build())
        }
    }

    private fun getVideoDuration(file: File): Long {
        val retriever = MediaMetadataRetriever()
        return try {
            retriever.setDataSource(file.absolutePath)
            val durationStr = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)
            durationStr?.toLongOrNull() ?: 0L
        } catch (e: Exception) {
            Log.e(TAG, "Errore nel recupero della durata del video: ${e.message}")
            0L
        } finally {
            try {
                retriever.release()
            } catch (_: Exception) {}
        }
    }

    private fun getVideoBitrate(file: File): Long {
        val retriever = MediaMetadataRetriever()
        return try {
            retriever.setDataSource(file.absolutePath)

            val bitrateStr = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_BITRATE)
            val metadataBitrate = bitrateStr?.toLongOrNull() ?: -1L

            if (metadataBitrate > 0) {
                metadataBitrate
            } else {
                val durationMs = getVideoDuration(file)
                if (durationMs > 0) {
                    val sizeInBits = file.length() * 8L
                    val durationInSec = durationMs / 1000.0
                    (sizeInBits / durationInSec).toLong()
                } else {
                    -1L
                }
            }
        } catch (e: Exception) {
            Log.e(TAG, "Errore nel calcolo del bitrate: ${e.message}")
            -1L
        } finally {
            try {
                retriever.release()
            } catch (_: Exception) {}
        }
    }

    private suspend fun compressVideo(
        context: Context,
        sourceFile: File,
        destFile: File,
        onProgress: (Double) -> Unit
    ): File = suspendCancellableCoroutine { continuation ->
        val listener = object : TranscoderListener {
            override fun onTranscodeProgress(progress: Double) {
                onProgress(progress)
            }
            override fun onTranscodeCompleted(successCode: Int) {
                continuation.resume(destFile)
            }
            override fun onTranscodeCanceled() {
                if (continuation.isActive) continuation.cancel()
            }
            override fun onTranscodeFailed(exception: Throwable) {
                if (continuation.isActive) continuation.resumeWithException(exception)
            }
        }

        val originalBitrate = getVideoBitrate(sourceFile)
        val fileSize = sourceFile.length()

        val targetResolution: Int
        val targetBitrate: Long

        when {
            fileSize > 50 * 1024 * 1024L -> {
                targetResolution = 360
                targetBitrate = if (originalBitrate > 0) minOf(400000L, (originalBitrate * 0.45).toLong()) else 400000L
            }
            fileSize > 20 * 1024 * 1024L -> {
                targetResolution = 480
                targetBitrate = if (originalBitrate > 0) minOf(650000L, (originalBitrate * 0.55).toLong()) else 650000L
            }
            else -> {
                targetResolution = 720
                targetBitrate = if (originalBitrate > 0) minOf(1100000L, (originalBitrate * 0.70).toLong()) else 1000000L
            }
        }

        val videoStrategy = DefaultVideoStrategy.atMost(targetResolution)
            .bitRate(targetBitrate)
            .frameRate(30)
            .build()

        val audioStrategy = DefaultAudioStrategy.builder().build()

        val future = Transcoder.into(destFile.absolutePath)
            .addDataSource(sourceFile.absolutePath)
            .setVideoTrackStrategy(videoStrategy)
            .setAudioTrackStrategy(audioStrategy)
            .setListener(listener)
            .transcode()

        continuation.invokeOnCancellation {
            future.cancel(true)
        }
    }

    private suspend fun compressImageSafely(context: Context, originalFile: File): File {
        return try {
            Compressor.compress(context, originalFile)
        } catch (e: Exception) {
            withContext(Dispatchers.IO) {
                val options = android.graphics.BitmapFactory.Options().apply {
                    inJustDecodeBounds = true
                }
                android.graphics.BitmapFactory.decodeFile(originalFile.absolutePath, options)

                var inSampleSize = 1
                val reqHeight = 1920
                val reqWidth = 1080
                val height = options.outHeight
                val width = options.outWidth
                if (height > reqHeight || width > reqWidth) {
                    val halfHeight = height / 2
                    val halfWidth = width / 2
                    while (halfHeight / inSampleSize >= reqHeight && halfWidth / inSampleSize >= reqWidth) {
                        inSampleSize *= 2
                    }
                }

                options.inJustDecodeBounds = false
                options.inSampleSize = inSampleSize

                val bitmap = android.graphics.BitmapFactory.decodeFile(originalFile.absolutePath, options)
                    ?: throw Exception("Errore decodifica bitmap")

                val fallbackFile = File(context.cacheDir, "fallback_${System.currentTimeMillis()}.jpg")
                val out = FileOutputStream(fallbackFile)

                bitmap.compress(android.graphics.Bitmap.CompressFormat.JPEG, 85, out)
                out.flush()
                out.close()
                bitmap.recycle()

                fallbackFile
            }
        }
    }
}
