package com.lollo1344.cryptionchat

import android.content.SharedPreferences
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class OfflineAndPendingQueueUnitTest {

    private class FakeSharedPreferences : SharedPreferences {
        val map = linkedMapOf<String, Any?>()

        override fun getAll(): MutableMap<String, *> = HashMap(map)
        override fun getString(key: String?, defValue: String?): String? = (map[key] as? String) ?: defValue
        @Suppress("UNCHECKED_CAST")
        override fun getStringSet(key: String?, defValues: MutableSet<String>?): MutableSet<String>? =
            (map[key] as? Set<String>)?.toMutableSet() ?: defValues
        override fun getInt(key: String?, defValue: Int): Int = (map[key] as? Int) ?: defValue
        override fun getLong(key: String?, defValue: Long): Long = (map[key] as? Long) ?: defValue
        override fun getFloat(key: String?, defValue: Float): Float = (map[key] as? Float) ?: defValue
        override fun getBoolean(key: String?, defValue: Boolean): Boolean = (map[key] as? Boolean) ?: defValue
        override fun contains(key: String?): Boolean = map.containsKey(key)
        override fun registerOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener?) {}
        override fun unregisterOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener?) {}

        override fun edit(): SharedPreferences.Editor = object : SharedPreferences.Editor {
            private val ops = mutableListOf<(MutableMap<String, Any?>) -> Unit>()

            override fun putString(key: String?, value: String?): SharedPreferences.Editor = apply {
                if (key != null) ops.add { if (value == null) it.remove(key) else it[key] = value }
            }
            override fun putStringSet(key: String?, values: MutableSet<String>?): SharedPreferences.Editor = apply {
                if (key != null) ops.add { if (values == null) it.remove(key) else it[key] = values.toSet() }
            }
            override fun putInt(key: String?, value: Int): SharedPreferences.Editor = apply {
                if (key != null) ops.add { it[key] = value }
            }
            override fun putLong(key: String?, value: Long): SharedPreferences.Editor = apply {
                if (key != null) ops.add { it[key] = value }
            }
            override fun putFloat(key: String?, value: Float): SharedPreferences.Editor = apply {
                if (key != null) ops.add { it[key] = value }
            }
            override fun putBoolean(key: String?, value: Boolean): SharedPreferences.Editor = apply {
                if (key != null) ops.add { it[key] = value }
            }
            override fun remove(key: String?): SharedPreferences.Editor = apply {
                if (key != null) ops.add { it.remove(key) }
            }
            override fun clear(): SharedPreferences.Editor = apply {
                ops.add { it.clear() }
            }
            override fun commit(): Boolean {
                apply()
                return true
            }
            override fun apply() {
                ops.forEach { it(map) }
                ops.clear()
            }
        }
    }

    @Test
    fun localGroupCache_savesLoadsAndClearsOnAccountSwitch() {
        val prefs = FakeSharedPreferences()
        val groups = listOf(
            Group(
                id = 10,
                groupName = "lollo & marco",
                groupCode = null,
                isAdminField = true,
                isPrivateChat = true,
                unreadCount = 2,
                profilePictureUrl = "pic.jpg",
                groupPictureUrl = null,
                lastMessageTimestamp = "2026-12-13 20:00:00",
                lastMessage = "DR1:abc",
                isOnline = true,
                membershipEpoch = 3,
                e2eeVersion = 2
            ),
            Group(
                id = 20,
                groupName = "Team",
                groupCode = "ABC123",
                isAdminField = false,
                isPrivateChat = false,
                unreadCount = 0,
                profilePictureUrl = null,
                groupPictureUrl = "team.jpg",
                lastMessageTimestamp = "2026-12-13 19:00:00",
                lastMessage = "SK1:xyz",
                isOnline = false,
                membershipEpoch = 1,
                e2eeVersion = 2
            )
        )

        LocalGroupCache.saveGroups(prefs, 7, groups)
        val restored = LocalGroupCache.loadGroups(prefs, 7)
        assertEquals(2, restored.size)
        assertEquals(10, restored[0].id)
        assertEquals("lollo & marco", restored[0].groupName)
        assertEquals(2, restored[0].e2eeVersion)
        assertEquals(3, restored[0].membershipEpoch)
        assertEquals(20, restored[1].id)

        // JSON corrotto non deve crashare
        prefs.edit().putString(LocalGroupCache.keyForUser(7), "{not-valid-json").commit()
        assertTrue(LocalGroupCache.loadGroups(prefs, 7).isEmpty())

        // Cambio account pulisce la cache gruppi del vecchio account
        LocalGroupCache.saveGroups(prefs, 7, groups)
        prefs.edit().putInt("last_session_user_id", 7).commit()
        SessionLifecycleHelper.prepareForAuthenticatedUser(prefs, newUserId = 9) {}
        assertTrue(LocalGroupCache.loadGroups(prefs, 7).isEmpty())
    }

    @Test
    fun pendingMessageManager_deduplicatesAndPreservesOrderOnMarkEncrypted() {
        val gId = 99991
        val id1 = "test-pending-1"
        val id2 = "test-pending-2"
        PendingMessageManager.removeMessage(id1)
        PendingMessageManager.removeMessage(id2)

        try {
            val m1 = PendingMessage(
                tempId = id1,
                userId = 1,
                groupId = gId,
                encryptedMessage = "",
                replyToMessageId = null,
                isViewOnce = false,
                mentionedUsersJson = null,
                plainText = "primo",
                username = "lollo",
                timestamp = "2026-12-13 20:00:00"
            )
            val m2 = m1.copy(tempId = id2, plainText = "secondo")

            PendingMessageManager.addMessage(m1)
            PendingMessageManager.addMessage(m1) // Duplicato con stesso tempId: ignorato
            PendingMessageManager.addMessage(m2)

            assertTrue(PendingMessageManager.hasPendingTextMessages(gId))
            assertEquals(listOf("primo", "secondo"), PendingMessageManager.getPendingMessagesAsMessages(gId).map { it.message })

            assertTrue(PendingMessageManager.markMessageEncrypted(id1, "DR1:cipher1"))
            assertTrue(PendingMessageManager.markMessageEncrypted(id2, "DR1:cipher2"))
            assertFalse(PendingMessageManager.markMessageEncrypted("non-existent-id", "DR1:x"))

            assertEquals(listOf("primo", "secondo"), PendingMessageManager.getPendingMessagesAsMessages(gId).map { it.message })
        } finally {
            PendingMessageManager.removeMessage(id1)
            PendingMessageManager.removeMessage(id2)
        }
        assertFalse(PendingMessageManager.hasPendingTextMessages(gId))
    }

    @Test
    fun senderKeyHelper_hasOwnSenderKeyReflectsLocalState() {
        SenderKeyHelper.setStorageForTests(SenderKeyHelper.InMemoryStorageBackend())
        assertFalse(SenderKeyHelper.hasOwnSenderKey(groupId = 42, myUserId = 7))
        SenderKeyHelper.getOrCreateMySenderKey(groupId = 42, myUserId = 7)
        assertTrue(SenderKeyHelper.hasOwnSenderKey(groupId = 42, myUserId = 7))
    }

    @Test
    fun pendingMessageManager_persistsTextAndAttachmentsAcrossReloadInFifoOrder() {
        val persistentBackend = PendingMessageManager.InMemoryOutboxBackend()
        PendingMessageManager.setStorageForTests(persistentBackend)
        val gId = 88801

        try {
            val text1 = PendingMessage(
                tempId = "offline-t1",
                userId = 7,
                groupId = gId,
                encryptedMessage = "DR1:cipher-1",
                replyToMessageId = null,
                isViewOnce = false,
                mentionedUsersJson = null,
                plainText = "Messaggio offline 1",
                username = "lollo",
                timestamp = "2026-12-20 10:00:00"
            )
            val photo2 = PendingMessage(
                tempId = "offline-img2",
                userId = 7,
                groupId = gId,
                encryptedMessage = "",
                replyToMessageId = null,
                isViewOnce = false,
                mentionedUsersJson = null,
                plainText = "Foto in galleria",
                username = "lollo",
                timestamp = "2026-12-20 10:00:05",
                isTextOnly = false,
                messageType = "image",
                fileLocalPath = "/data/user/0/com.lollo1344.cryptionchat/files/pending_uploads/photo.jpg",
                fileName = "photo.jpg",
                fileSize = 12345L,
                fileMimeType = "image/jpeg",
                isMediaPrepared = false
            )
            val text3 = text1.copy(
                tempId = "offline-t3",
                encryptedMessage = "",
                plainText = "Messaggio cold-path 3",
                timestamp = "2026-12-20 10:00:10"
            )

            PendingMessageManager.addMessage(text1)
            PendingMessageManager.addMessage(photo2)
            PendingMessageManager.addMessage(text3)

            assertTrue(
                PendingMessageManager.markMediaPrepared(
                    tempId = "offline-img2",
                    fileLocalPath = "/data/user/0/com.lollo1344.cryptionchat/files/pending_uploads/photo.jpg",
                    fileName = "photo.jpg",
                    fileSize = 54321L,
                    audioDuration = null,
                    fileMimeType = "image/jpeg",
                    messageType = "image",
                    encryptedMetadata = "DR1:meta-2",
                    fileKeyHex = "aa".repeat(32),
                    fileIvHex = "bb".repeat(16),
                    e2eeVersion = 2
                )
            )

            // Simula chiusura e riapertura completa dell'app mentre si è 100% offline
            PendingMessageManager.clearAllInMemoryAndCancel()
            assertFalse(PendingMessageManager.hasUnsentMessages(gId))

            PendingMessageManager.setStorageForTests(persistentBackend)
            assertTrue(PendingMessageManager.hasUnsentMessages(gId))

            val restored = PendingMessageManager.getPendingMessagesAsMessages(gId)
            assertEquals(listOf("offline-t1", "offline-img2", "offline-t3"), restored.map { it.tempId })
            assertEquals(listOf(-1, -1, -1), restored.map { it.status })
            assertEquals(54321L, restored[1].fileSize)

            val preview = PendingMessageManager.getLatestPendingPreviewForGroup(null, gId)
            assertEquals("Messaggio cold-path 3", preview?.previewText)
            assertEquals(3, preview?.pendingCount)
            assertEquals(false, preview?.isSentAwaitingSync)
        } finally {
            PendingMessageManager.clearMessagesForGroup(null, gId)
            PendingMessageManager.setStorageForTests(PendingMessageManager.InMemoryOutboxBackend())
        }
    }

    @Test
    fun retryBackoffAndChatMetaCache_behaveDeterministicallyAndClearOnAccountSwitch() {
        assertEquals(0L, PendingMessageManager.computeRetryBackoffMs(0))
        assertEquals(2_000L, PendingMessageManager.computeRetryBackoffMs(1))
        assertEquals(4_000L, PendingMessageManager.computeRetryBackoffMs(2))
        assertEquals(8_000L, PendingMessageManager.computeRetryBackoffMs(3))
        assertEquals(16_000L, PendingMessageManager.computeRetryBackoffMs(4))
        assertEquals(32_000L, PendingMessageManager.computeRetryBackoffMs(5))
        assertEquals(60_000L, PendingMessageManager.computeRetryBackoffMs(6))
        assertEquals(60_000L, PendingMessageManager.computeRetryBackoffMs(12))

        val prefs = FakeSharedPreferences()
        LocalChatMetaCache.saveMeta(
            prefs,
            LocalChatMetaCache.CachedChatMeta(
                groupId = 55,
                isCurrentUserAdmin = true,
                adminsOnlyChat = true,
                autoDeleteMinutes = 15,
                groupPictureUrl = "grp.png",
                e2eeVersion = 2,
                membershipEpoch = 4,
                otherUserId = 99
            )
        )
        LocalChatMetaCache.saveMembers(
            prefs,
            55,
            listOf(GroupMember(99, "marco", false, null, null, false))
        )

        val loadedMeta = LocalChatMetaCache.loadMeta(prefs, 55)
        assertEquals(true, loadedMeta?.adminsOnlyChat)
        assertEquals(4, loadedMeta?.membershipEpoch)
        assertEquals(99, loadedMeta?.otherUserId)
        assertEquals(1, LocalChatMetaCache.loadMembers(prefs, 55).size)

        prefs.edit().putInt("last_session_user_id", 7).commit()
        SessionLifecycleHelper.prepareForAuthenticatedUser(prefs, newUserId = 12) {}
        assertEquals(null, LocalChatMetaCache.loadMeta(prefs, 55))
        assertTrue(LocalChatMetaCache.loadMembers(prefs, 55).isEmpty())
    }
}
