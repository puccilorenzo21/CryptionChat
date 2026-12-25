package com.lollo1344.cryptionchat

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class MultiDeviceV80UnitTest {

    private lateinit var store: IdentityKeyManager.InMemoryTrustedIdentityStore

    @Before
    fun setup() {
        store = IdentityKeyManager.InMemoryTrustedIdentityStore()
        IdentityKeyManager.setStorageForTests(identityBackend = store)
        IdentityKeyManager.clearRuntimeCaches()
        X3dhHelper.clearRuntimeCaches()
        DoubleRatchetHelper.clearRuntimeCaches()
        SenderKeyHelper.clearRuntimeCaches()
        DoubleRatchetHelper.clearAllSessionsKeepVault()
        SenderKeyHelper.clearAll()
        E2eeSessionOrchestrator.clearTransientStateForTests()
    }

    @Test
    fun deviceCert_signVerify_andTamperRejected() {
        val primaryId = IdentityKeyManager.ensureLocalIdentity(null, 10)
        val webSign = EcdhHelper.generateKeyPair()!! // (priv, pub)
        val webDh = EcdhHelper.generateKeyPair()!!   // (priv, pub)
        val ts = 1_700_000_000_000L

        val data = IdentityKeyManager.buildDeviceCertSignedData(
            userId = 10,
            deviceNum = 2,
            devIkSignPubB64 = webSign.second,
            devIkDhPubB64 = webDh.second,
            certTs = ts
        )
        val sig = EcdhHelper.signData(primaryId.ikSignPrivB64, data)
        assertNotNull(sig)

        assertTrue(
            IdentityKeyManager.verifyDeviceCert(
                primaryIkSignPubB64 = primaryId.ikSignPubB64,
                userId = 10,
                deviceNum = 2,
                devIkSignPubB64 = webSign.second,
                devIkDhPubB64 = webDh.second,
                certTs = ts,
                certSigB64 = sig!!
            )
        )

        // Wrong deviceNum must fail
        assertFalse(
            IdentityKeyManager.verifyDeviceCert(
                primaryIkSignPubB64 = primaryId.ikSignPubB64,
                userId = 10,
                deviceNum = 3,
                devIkSignPubB64 = webSign.second,
                devIkDhPubB64 = webDh.second,
                certTs = ts,
                certSigB64 = sig
            )
        )

        // Tampered DH key must fail
        val attackerDh = EcdhHelper.generateKeyPair()!!
        assertFalse(
            IdentityKeyManager.verifyDeviceCert(
                primaryIkSignPubB64 = primaryId.ikSignPubB64,
                userId = 10,
                deviceNum = 2,
                devIkSignPubB64 = webSign.second,
                devIkDhPubB64 = attackerDh.second,
                certTs = ts,
                certSigB64 = sig
            )
        )
    }

    @Test
    fun tofu_certifiedSecondaryAutoTrusted_withoutKeyChanged() {
        val peerPrimary = IdentityKeyManager.ensureLocalIdentity(null, 20)
        // Pin primary device 1 and verify it
        val res1 = IdentityKeyManager.evaluateOrPinIdentity(
            context = null,
            peerUserId = 20,
            ikSignPubB64 = peerPrimary.ikSignPubB64,
            ikDhPubB64 = peerPrimary.ikDhPubB64,
            deviceNum = 1,
            platform = "android",
            isPrimary = true
        )
        assertTrue(res1.allowed)
        assertFalse(res1.keyChanged)
        IdentityKeyManager.confirmVerifiedIdentity(null, 20, peerPrimary.ikSignPubB64, peerPrimary.ikDhPubB64)

        // Sign a valid CC-DEV-CERT-v1 for secondary Web device 2
        val webSign = EcdhHelper.generateKeyPair()!! // (priv, pub)
        val webDh = EcdhHelper.generateKeyPair()!!   // (priv, pub)
        val ts = System.currentTimeMillis()
        val certSig = EcdhHelper.signData(
            peerPrimary.ikSignPrivB64,
            IdentityKeyManager.buildDeviceCertSignedData(20, 2, webSign.second, webDh.second, ts)
        )!!

        val res2 = IdentityKeyManager.evaluateOrPinIdentity(
            context = null,
            peerUserId = 20,
            ikSignPubB64 = webSign.second,
            ikDhPubB64 = webDh.second,
            deviceNum = 2,
            authByDeviceNum = 1,
            authCertSig = certSig,
            authCertTs = ts,
            platform = "web",
            isPrimary = false
        )
        assertTrue(res2.allowed)
        assertFalse(res2.keyChanged)
        assertEquals(2, res2.entity?.deviceNum)
        assertEquals(1, res2.entity?.authByDeviceNum)
        assertEquals(certSig, res2.entity?.authCertSig)
        assertEquals(TrustedIdentityEntity.STATE_VERIFIED, res2.trustState)

        // Primary device 1 must stay untouched and trusted
        assertTrue(IdentityKeyManager.isIdentityAllowedForSend(null, 20, 1))
        assertTrue(IdentityKeyManager.isIdentityAllowedForSend(null, 20, 2))
        assertEquals(2, IdentityKeyManager.getAllTrustedIdentitiesForPeer(null, 20).size)

        // Uncertified key change on device 2 must only flag device 2, not device 1
        val badSign = EcdhHelper.generateKeyPair()!!
        val badDh = EcdhHelper.generateKeyPair()!!
        val resBad = IdentityKeyManager.evaluateOrPinIdentity(
            context = null,
            peerUserId = 20,
            ikSignPubB64 = badSign.second,
            ikDhPubB64 = badDh.second,
            deviceNum = 2,
            platform = "web",
            isPrimary = false
        )
        assertFalse(resBad.allowed)
        assertTrue(resBad.keyChanged)
        assertTrue(IdentityKeyManager.isIdentityAllowedForSend(null, 20, 1))
        assertFalse(IdentityKeyManager.isIdentityAllowedForSend(null, 20, 2))
    }

    @Test
    fun pairwiseSessionKey_separatesDevices() {
        assertEquals("pw_2", DoubleRatchetHelper.pairwiseSessionKey(2))
        assertEquals("pw_2", DoubleRatchetHelper.pairwiseSessionKey(2, 1))
        assertEquals("pw_2_d2", DoubleRatchetHelper.pairwiseSessionKey(2, 2))
        assertNotEquals(
            DoubleRatchetHelper.pairwiseSessionKey(2, 1),
            DoubleRatchetHelper.pairwiseSessionKey(2, 2)
        )
    }

    @Test
    fun senderKey_sk1AndSk2_roundtrip_andSiblingAllowed() {
        val groupId = 55
        val aliceUid = 7
        val aliceDev1Key = IdentityKeyManager.ensureLocalIdentity(null, aliceUid)
        val aliceDev2Sign = EcdhHelper.generateKeyPair()!!
        val aliceDev2Dh = EcdhHelper.generateKeyPair()!!

        // Dev 1 creates SK1 and exports distribution BEFORE encrypting
        val state1 = SenderKeyHelper.getOrCreateMySenderKey(groupId, aliceUid, 1)
        val dist1 = SenderKeyHelper.exportDistributionJson(groupId, aliceUid, aliceDev1Key.ikSignPrivB64, 1, 1)
        val enc1 = SenderKeyHelper.encryptGroupMessage(groupId, aliceUid, "hello from android", 1)
        assertNotNull(enc1)
        assertTrue(enc1!!.startsWith(SenderKeyHelper.SK_PREFIX))
        assertEquals(state1.chainId, SenderKeyHelper.parseEnvelopeHeader(enc1)?.chainId)

        // Dev 2 creates SK2 (separate storage key!) and exports distribution BEFORE encrypting
        val state2 = SenderKeyHelper.getOrCreateMySenderKey(groupId, aliceUid, 2)
        val dist2 = SenderKeyHelper.exportDistributionJson(groupId, aliceUid, aliceDev2Sign.first, 2, 3)
        val enc2 = SenderKeyHelper.encryptGroupMessage(groupId, aliceUid, "hello from web", 2)
        assertNotNull(enc2)
        assertTrue(enc2!!.startsWith(SenderKeyHelper.SK2_PREFIX))
        assertEquals(2, SenderKeyHelper.parseEnvelopeHeader(enc2)?.senderDeviceNum)

        // Clear and import dev 2's SK2 into dev 1 (same user_id, different deviceNum -> ALLOWED!)
        SenderKeyHelper.clearAll()
        SenderKeyHelper.getOrCreateMySenderKey(groupId, aliceUid, 1)
        val importedSibling = SenderKeyHelper.importDistributionJson(
            json = dist2,
            expectedGroupId = groupId,
            expectedSenderId = aliceUid,
            myUserId = aliceUid,
            pinnedIkSignPubB64 = aliceDev2Sign.second,
            expectedSenderDeviceNum = 2,
            myDeviceNum = 1
        )
        assertTrue(importedSibling)
        assertEquals("hello from web", SenderKeyHelper.decryptGroupMessage(enc2))

        // Importing SAME deviceNum (1 into 1) MUST be blocked
        val blockedSelfOverwrite = SenderKeyHelper.importDistributionJson(
            json = dist1,
            expectedGroupId = groupId,
            expectedSenderId = aliceUid,
            myUserId = aliceUid,
            pinnedIkSignPubB64 = aliceDev1Key.ikSignPubB64,
            expectedSenderDeviceNum = 1,
            myDeviceNum = 1
        )
        assertFalse(blockedSelfOverwrite)

        // Wrong signature key must reject SK2 distribution
        SenderKeyHelper.clearAll()
        val rejectedWrongKey = SenderKeyHelper.importDistributionJson(
            json = dist2,
            expectedGroupId = groupId,
            expectedSenderId = aliceUid,
            myUserId = 99,
            pinnedIkSignPubB64 = aliceDev2Dh.second,
            expectedSenderDeviceNum = 2,
            myDeviceNum = 1
        )
        assertFalse(rejectedWrongKey)
        assertNull(SenderKeyHelper.decryptGroupMessage(enc2))
        assertNotEquals(state1.chainKeyB64, state2.chainKeyB64)

        // Stripped signature on ver==2 / sender_device_num > 1 MUST be rejected
        val strippedDist2 = dist2.replace(Regex("\"ik_sig_b64\"\\s*:\\s*\"[^\"]*\""), "\"ik_sig_b64\":\"\"")
        val rejectedUnsignedV2 = SenderKeyHelper.importDistributionJson(
            json = strippedDist2,
            expectedGroupId = groupId,
            expectedSenderId = aliceUid,
            myUserId = 99,
            pinnedIkSignPubB64 = aliceDev2Sign.second,
            expectedSenderDeviceNum = 2,
            myDeviceNum = 1
        )
        assertFalse(rejectedUnsignedV2)
        assertNull(SenderKeyHelper.decryptGroupMessage(enc2))
    }

    @Test
    fun tofu_nonPrimaryDeviceCertRejected() {
        val primary = IdentityKeyManager.ensureLocalIdentity(null, 30)
        val dev2Sign = EcdhHelper.generateKeyPair()!!
        val dev2Dh = EcdhHelper.generateKeyPair()!!
        val dev3Sign = EcdhHelper.generateKeyPair()!!
        val dev3Dh = EcdhHelper.generateKeyPair()!!
        val ts = System.currentTimeMillis()

        // Pin primary device 1 (verified) and secondary device 2
        IdentityKeyManager.evaluateOrPinIdentity(null, 30, primary.ikSignPubB64, primary.ikDhPubB64, deviceNum = 1, isPrimary = true)
        IdentityKeyManager.confirmVerifiedIdentity(null, 30, primary.ikSignPubB64, primary.ikDhPubB64)
        val dev2CertByPrimary = EcdhHelper.signData(
            primary.ikSignPrivB64,
            IdentityKeyManager.buildDeviceCertSignedData(30, 2, dev2Sign.second, dev2Dh.second, ts)
        )!!
        IdentityKeyManager.evaluateOrPinIdentity(null, 30, dev2Sign.second, dev2Dh.second, deviceNum = 2, authByDeviceNum = 1, authCertSig = dev2CertByPrimary, authCertTs = ts, isPrimary = false)

        // Device 2 tries to certify device 3 -> must NOT inherit primary certification/verified state
        val dev3CertByDev2 = EcdhHelper.signData(
            dev2Sign.first,
            IdentityKeyManager.buildDeviceCertSignedData(30, 3, dev3Sign.second, dev3Dh.second, ts)
        )!!
        val res3 = IdentityKeyManager.evaluateOrPinIdentity(
            context = null,
            peerUserId = 30,
            ikSignPubB64 = dev3Sign.second,
            ikDhPubB64 = dev3Dh.second,
            deviceNum = 3,
            authByDeviceNum = 2,
            authCertSig = dev3CertByDev2,
            authCertTs = ts,
            isPrimary = false
        )
        assertNull(res3.entity?.authCertSig)
        assertEquals(TrustedIdentityEntity.STATE_UNVERIFIED, res3.trustState)
    }
}
