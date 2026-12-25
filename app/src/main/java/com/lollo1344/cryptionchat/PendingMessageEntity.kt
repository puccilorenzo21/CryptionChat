package com.lollo1344.cryptionchat

import androidx.room.Entity
import androidx.room.Index
import androidx.room.PrimaryKey

@Entity(
    tableName = "pending_outbox",
    indices = [Index(value = ["tempId"], unique = true), Index(value = ["groupId"])]
)
data class PendingMessageEntity(
    @PrimaryKey(autoGenerate = true) val seqId: Long = 0L,
    val tempId: String,
    val userId: Int,
    val groupId: Int,
    val encryptedMessage: String,
    val replyToMessageId: Int?,
    val isViewOnce: Boolean,
    val mentionedUsersJson: String?,
    val plainText: String,
    val username: String,
    val timestamp: String,
    val replyToUsername: String?,
    val replyToContent: String?,
    val isTextOnly: Boolean,
    val messageType: String,
    val fileLocalPath: String?,
    val fileName: String?,
    val fileSize: Long?,
    val audioDuration: Int?,
    val fileMimeType: String?,
    val isMediaPrepared: Boolean = true,
    val isPrivateChat: Boolean = false,
    val groupName: String? = null,
    val e2eeVersion: Int = 2,
    val fileKeyHex: String? = null,
    val fileIvHex: String? = null,
    val createdAtMs: Long = System.currentTimeMillis(),
    val envelopesJson: String? = null,
    val expectedDevices: String? = null
)
