package com.lollo1344.cryptionchat

import androidx.room.Dao
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.Query

@Dao
interface PendingMessageDao {

    @Query("SELECT * FROM pending_outbox ORDER BY seqId ASC")
    fun getAllOrderedSync(): List<PendingMessageEntity>

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    fun insertOrReplaceSync(entity: PendingMessageEntity): Long

    @Query("SELECT seqId FROM pending_outbox WHERE tempId = :tempId LIMIT 1")
    fun getSeqIdByTempIdSync(tempId: String): Long?

    @Query("UPDATE pending_outbox SET encryptedMessage = :encryptedMessage, fileKeyHex = COALESCE(:fileKeyHex, fileKeyHex), fileIvHex = COALESCE(:fileIvHex, fileIvHex), e2eeVersion = :e2eeVersion, envelopesJson = :envelopesJson, expectedDevices = :expectedDevices WHERE tempId = :tempId")
    fun updateEncryptionSync(
        tempId: String,
        encryptedMessage: String,
        fileKeyHex: String? = null,
        fileIvHex: String? = null,
        e2eeVersion: Int = 2,
        envelopesJson: String? = null,
        expectedDevices: String? = null
    )

    @Query(
        """
        UPDATE pending_outbox
        SET fileLocalPath = :fileLocalPath,
            fileName = :fileName,
            fileSize = :fileSize,
            audioDuration = :audioDuration,
            fileMimeType = :fileMimeType,
            messageType = :messageType,
            isMediaPrepared = :isMediaPrepared,
            encryptedMessage = CASE WHEN :encryptedMessage != '' THEN :encryptedMessage ELSE encryptedMessage END,
            fileKeyHex = COALESCE(:fileKeyHex, fileKeyHex),
            fileIvHex = COALESCE(:fileIvHex, fileIvHex),
            e2eeVersion = :e2eeVersion
        WHERE tempId = :tempId
        """
    )
    fun updateMediaPreparedSync(
        tempId: String,
        fileLocalPath: String?,
        fileName: String?,
        fileSize: Long?,
        audioDuration: Int?,
        fileMimeType: String?,
        messageType: String,
        isMediaPrepared: Boolean,
        encryptedMessage: String = "",
        fileKeyHex: String? = null,
        fileIvHex: String? = null,
        e2eeVersion: Int = 2
    )

    @Query("DELETE FROM pending_outbox WHERE tempId = :tempId")
    fun deleteByTempIdSync(tempId: String)

    @Query("DELETE FROM pending_outbox WHERE groupId = :groupId")
    fun deleteByGroupIdSync(groupId: Int)

    @Query("DELETE FROM pending_outbox")
    fun clearAllSync()
}
