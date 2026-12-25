package com.lollo1344.cryptionchat

import androidx.room.Entity

/**
 * Entità Room per il pinning TOFU (Trust On First Use) per singolo dispositivo `(peerUserId, deviceNum)`.
 * I dispositivi secondari certificati dal primario tramite `CC-DEV-CERT-v1` vengono fidati senza falsi
 * allarmi `KEY_CHANGED`.
 */
@Entity(
    tableName = "trusted_identities",
    primaryKeys = ["peerUserId", "deviceNum"]
)
data class TrustedIdentityEntity(
    val peerUserId: Int,
    val deviceNum: Int = 1,
    val ikSignPubB64: String,
    val ikDhPubB64: String,
    val fingerprintHex: String,
    val trustState: String,
    val firstSeenAt: Long,
    val verifiedAt: Long? = null,
    val authByDeviceNum: Int? = null,
    val authCertSig: String? = null,
    val authCertTs: Long? = null,
    val platform: String? = null,
    val isPrimary: Boolean = (deviceNum == 1)
) {
    companion object {
        const val STATE_UNVERIFIED = "UNVERIFIED"
        const val STATE_VERIFIED = "VERIFIED"
        const val STATE_KEY_CHANGED = "KEY_CHANGED"
    }
}
