package com.lollo1344.cryptionchat

import android.content.SharedPreferences
import com.google.gson.Gson
import com.google.gson.reflect.TypeToken

/**
 * Cache locale cifrata (su SecurePrefs) dei metadati e dei membri di ciascuna chat/gruppo.
 * Permette apertura istantanea 100% offline con menzioni, verifica identità TOFU,
 * permessi admin, foto profilo/gruppo e fast-path E2EE v2 senza attendere la rete.
 */
object LocalChatMetaCache {

    const val MEMBERS_PREFIX = "cached_members_v1_"
    const val META_PREFIX = "chat_meta_v1_"

    private val gson = Gson()
    private val membersListType = object : TypeToken<List<GroupMember>>() {}.type

    data class CachedChatMeta(
        val groupId: Int,
        val isCurrentUserAdmin: Boolean = false,
        val adminsOnlyChat: Boolean = false,
        val autoDeleteMinutes: Int = 0,
        val groupPictureUrl: String? = null,
        val e2eeVersion: Int = 1,
        val membershipEpoch: Int = 1,
        val otherUserId: Int = -1
    )

    fun saveMembers(prefs: SharedPreferences, groupId: Int, members: List<GroupMember>) {
        if (groupId <= 0 || members.isEmpty()) return
        try {
            prefs.edit().putString("$MEMBERS_PREFIX$groupId", gson.toJson(members)).apply()
        } catch (_: Exception) {
        }
    }

    fun loadMembers(prefs: SharedPreferences, groupId: Int): List<GroupMember> {
        if (groupId <= 0) return emptyList()
        val raw = prefs.getString("$MEMBERS_PREFIX$groupId", null)
        if (raw.isNullOrBlank()) return emptyList()
        return try {
            gson.fromJson<List<GroupMember>>(raw, membersListType) ?: emptyList()
        } catch (_: Exception) {
            emptyList()
        }
    }

    fun saveMeta(prefs: SharedPreferences, meta: CachedChatMeta) {
        if (meta.groupId <= 0) return
        try {
            prefs.edit().putString("$META_PREFIX${meta.groupId}", gson.toJson(meta)).apply()
        } catch (_: Exception) {
        }
    }

    fun loadMeta(prefs: SharedPreferences, groupId: Int): CachedChatMeta? {
        if (groupId <= 0) return null
        val raw = prefs.getString("$META_PREFIX$groupId", null)
        if (raw.isNullOrBlank()) return null
        return try {
            gson.fromJson(raw, CachedChatMeta::class.java)
        } catch (_: Exception) {
            null
        }
    }
}
