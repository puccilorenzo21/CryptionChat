package com.lollo1344.cryptionchat

import android.content.SharedPreferences
import com.google.gson.Gson
import com.google.gson.reflect.TypeToken

/**
 * Cache locale cifrata (su SecurePrefs) della lista chat/gruppi dell'utente.
 * Permette l'apertura e la consultazione immediata della home e dei messaggi locali
 * anche completamente offline o con segnale molto debole.
 */
object LocalGroupCache {

    private const val KEY_PREFIX = "cached_groups_v1_"
    private val gson = Gson()
    private val listType = object : TypeToken<List<Group>>() {}.type

    internal fun keyForUser(userId: Int): String = "$KEY_PREFIX$userId"

    fun saveGroups(prefs: SharedPreferences, userId: Int, groups: List<Group>) {
        if (userId <= 0) return
        try {
            val json = gson.toJson(groups)
            prefs.edit().putString(keyForUser(userId), json).apply()
        } catch (_: Exception) {
        }
    }

    fun loadGroups(prefs: SharedPreferences, userId: Int): List<Group> {
        if (userId <= 0) return emptyList()
        val raw = prefs.getString(keyForUser(userId), null)
        if (raw.isNullOrBlank()) return emptyList()
        return try {
            gson.fromJson<List<Group>>(raw, listType) ?: emptyList()
        } catch (_: Exception) {
            emptyList()
        }
    }

    fun clearGroups(prefs: SharedPreferences, userId: Int) {
        if (userId <= 0) return
        prefs.edit().remove(keyForUser(userId)).apply()
    }
}
