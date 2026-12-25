package com.lollo1344.cryptionchat

import com.google.gson.Gson
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.security.KeyPairGenerator
import java.security.spec.ECGenParameterSpec
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.spec.IvParameterSpec
import javax.crypto.spec.SecretKeySpec

class E2eeSecurityAndRealignUnitTest {

    private class UserEnv(val userId: Int) {
        val keyStorage = IdentityKeyManager.InMemoryKeyStorage()
        val identityStore = IdentityKeyManager.InMemoryTrustedIdentityStore()
        val drStorage = TrackingDrStorage()
        val skStorage = SenderKeyHelper.InMemoryStorageBackend()

        fun activate() {
            X3dhHelper.setStorageForTests(keyStorage, identityStore, drStorage)
            SenderKeyHelper.setStorageForTests(skStorage)
        }
    }

    private class TrackingDrStorage : DoubleRatchetHelper.StorageBackend {
        private val inner = DoubleRatchetHelper.InMemoryStorageBackend()
        val quarantined = mutableMapOf<String, String>()

        override fun loadSessionJson(keyHash: String): String? = inner.loadSessionJson(keyHash)
        override fun saveSessionJson(keyHash: String, json: String) = inner.saveSessionJson(keyHash, json)
        override fun deleteSessionJson(keyHash: String) = inner.deleteSessionJson(keyHash)
        override fun clearAllSessions() = inner.clearAllSessions()
        override fun getVaultPlaintext(ciphertextHash: String): String? = inner.getVaultPlaintext(ciphertextHash)
        override fun putVaultPlaintext(ciphertextHash: String, sessionId: String, plaintext: String) =
            inner.putVaultPlaintext(ciphertextHash, sessionId, plaintext)
        override fun deleteVaultBySession(sessionId: String) = inner.deleteVaultBySession(sessionId)
        override fun clearAllVault() = inner.clearAllVault()
        override fun quarantineCorruptedSession(keyHash: String, rawJson: String) {
            quarantined[keyHash] = rawJson
        }
    }

    @Test
    fun senderKeyImport_rejectsCrossGroupCrossSenderSelfOverwriteAndBadIkSig() {
        val alice = UserEnv(1)
        val mallory = UserEnv(2)
        val bob = UserEnv(3)
        val groupA = 100
        val groupB = 200

        alice.activate()
        val aliceId = IdentityKeyManager.ensureLocalIdentity(userId = alice.userId)
        val aliceDistSigned = SenderKeyHelper.exportDistributionJson(groupA, alice.userId, aliceId.ikSignPrivB64)

        mallory.activate()
        val malloryId = IdentityKeyManager.ensureLocalIdentity(userId = mallory.userId)
        val mallorySk = SenderKeyHelper.getOrCreateMySenderKey(groupB, mallory.userId)
        val spoofedAsAlice = Gson().toJson(
            SenderKeyHelper.SenderKeyDistributionMessage(
                ver = 1,
                groupId = groupB,
                senderUserId = alice.userId,
                chainId = mallorySk.chainId,
                iteration = 0,
                chainKeyB64 = mallorySk.chainKeyB64,
                sigPubB64 = mallorySk.sigPubB64
            )
        )
        val spoofedAsBob = Gson().toJson(
            SenderKeyHelper.SenderKeyDistributionMessage(
                ver = 1,
                groupId = groupA,
                senderUserId = bob.userId,
                chainId = mallorySk.chainId,
                iteration = 0,
                chainKeyB64 = mallorySk.chainKeyB64,
                sigPubB64 = mallorySk.sigPubB64
            )
        )

        bob.activate()
        val bobOwn = SenderKeyHelper.getOrCreateMySenderKey(groupA, bob.userId)

        // Cross-group & cross-sender rejected
        assertFalse(SenderKeyHelper.importDistributionJson(aliceDistSigned, expectedGroupId = groupB, expectedSenderId = alice.userId, myUserId = bob.userId))
        assertFalse(SenderKeyHelper.importDistributionJson(spoofedAsAlice, expectedGroupId = groupB, expectedSenderId = mallory.userId, myUserId = bob.userId))
        // Self-key overwrite rejected (both via myUserId and via sigPrivB64 guard)
        assertFalse(SenderKeyHelper.importDistributionJson(spoofedAsBob, expectedGroupId = groupA, expectedSenderId = mallory.userId, myUserId = bob.userId))
        assertFalse(SenderKeyHelper.importDistributionJson(spoofedAsBob))
        assertEquals(bobOwn.chainId, SenderKeyHelper.getMySenderKeyChainId(groupA, bob.userId))

        // Valid IK_sign signature accepted; wrong pinned IK_sign rejected
        assertFalse(
            SenderKeyHelper.importDistributionJson(
                json = aliceDistSigned,
                expectedGroupId = groupA,
                expectedSenderId = alice.userId,
                myUserId = bob.userId,
                pinnedIkSignPubB64 = malloryId.ikSignPubB64
            )
        )
        assertTrue(
            SenderKeyHelper.importDistributionJson(
                json = aliceDistSigned,
                expectedGroupId = groupA,
                expectedSenderId = alice.userId,
                myUserId = bob.userId,
                pinnedIkSignPubB64 = aliceId.ikSignPubB64
            )
        )
    }

    @Test
    fun ikDhV2Signature_bindsUserIdAndSupportsLegacyV1Fallback() {
        val alice = UserEnv(11)
        alice.activate()
        val upload = IdentityKeyManager.ensureLocalBundle(userId = alice.userId)
        assertNotNull(upload.ikDhSigV2B64)

        // Matching userId accepted
        assertTrue(
            IdentityKeyManager.verifyIkDhSignature(
                userId = alice.userId,
                ikSignPubB64 = upload.ikSignPubB64,
                ikDhPubB64 = upload.ikDhPubB64,
                ikDhSigV1B64 = upload.ikDhSigB64,
                ikDhSigV2B64 = upload.ikDhSigV2B64
            )
        )
        // Cross-user reflection blocked when v2 signature present
        assertFalse(
            IdentityKeyManager.verifyIkDhSignature(
                userId = alice.userId + 1,
                ikSignPubB64 = upload.ikSignPubB64,
                ikDhPubB64 = upload.ikDhPubB64,
                ikDhSigV1B64 = upload.ikDhSigB64,
                ikDhSigV2B64 = upload.ikDhSigV2B64
            )
        )
        // Legacy peer (v2 absent) still verifies v1 signature
        assertTrue(
            IdentityKeyManager.verifyIkDhSignature(
                userId = alice.userId,
                ikSignPubB64 = upload.ikSignPubB64,
                ikDhPubB64 = upload.ikDhPubB64,
                ikDhSigV1B64 = upload.ikDhSigB64,
                ikDhSigV2B64 = null
            )
        )
        // Full bundle rejects userId mismatch even without v2 sig (via spk_sig binding)
        assertFalse(
            IdentityKeyManager.verifyRemoteBundle(
                userId = alice.userId + 1,
                ikSignPubB64 = upload.ikSignPubB64,
                ikDhPubB64 = upload.ikDhPubB64,
                ikDhSigB64 = upload.ikDhSigB64,
                spkId = upload.spkId,
                spkPubB64 = upload.spkPubB64,
                spkSigB64 = upload.spkSigB64,
                spkCreatedAt = upload.spkCreatedAt,
                ikDhSigV2B64 = null
            )
        )
    }

    @Test
    fun recoveryRequest_rejectsCrossTypeAndStaleTimestamp() {
        val alice = UserEnv(31)
        val bob = UserEnv(32)
        alice.activate()
        val idAlice = IdentityKeyManager.ensureLocalIdentity(userId = alice.userId)
        val signedSkReq = E2eeSessionOrchestrator.buildSignedRecoveryRequest(
            myUserId = alice.userId,
            groupId = 999,
            type = "sender_key_request",
            failedChainId = 7,
            resetPairwise = true
        )!!
        val skReqJson = Gson().toJson(signedSkReq)

        // Forge stale timestamp (> 24h)
        val staleUnsigned = signedSkReq.copy(timestamp = System.currentTimeMillis() - 48L * 60L * 60L * 1000L, sigB64 = "")
        val staleSig = EcdhHelper.signData(
            idAlice.ikSignPrivB64,
            "CC-KREQ-v1|${staleUnsigned.type}|${staleUnsigned.groupId}|${staleUnsigned.requesterId}|${staleUnsigned.failedChainId}|1|${staleUnsigned.timestamp}".toByteArray(Charsets.UTF_8)
        )!!
        val staleJson = Gson().toJson(staleUnsigned.copy(sigB64 = staleSig))

        bob.activate()
        IdentityKeyManager.evaluateOrPinIdentity(
            peerUserId = alice.userId,
            ikSignPubB64 = idAlice.ikSignPubB64,
            ikDhPubB64 = idAlice.ikDhPubB64
        )
        // Matching type & fresh timestamp valid
        assertNotNull(
            E2eeSessionOrchestrator.verifyRecoveryRequest(
                expectedSenderId = alice.userId,
                payloadJson = skReqJson,
                expectedGroupId = 999,
                myUserId = bob.userId,
                expectedType = "sender_key_request"
            )
        )
        // Cross-type replay rejected
        assertNull(
            E2eeSessionOrchestrator.verifyRecoveryRequest(
                expectedSenderId = alice.userId,
                payloadJson = skReqJson,
                expectedGroupId = 999,
                myUserId = bob.userId,
                expectedType = "pairwise_rekey_request"
            )
        )
        // Stale request rejected
        assertNull(
            E2eeSessionOrchestrator.verifyRecoveryRequest(
                expectedSenderId = alice.userId,
                payloadJson = staleJson,
                expectedGroupId = 999,
                myUserId = bob.userId,
                expectedType = "sender_key_request"
            )
        )
    }

    @Test
    fun encryptionHelper_enforcesTagLengthAadPaddingAndNoV2Downgrade() {
        val k = ByteArray(32) { (it + 1).toByte() }.joinToString("") { "%02x".format(it) }
        val iv = ByteArray(16) { (it + 2).toByte() }.joinToString("") { "%02x".format(it) }
        val aad = "group=5|type=signal".toByteArray(Charsets.UTF_8)
        val wrongAad = "group=6|type=signal".toByteArray(Charsets.UTF_8)

        val ct = EncryptionHelper.encryptDirect("secret", k, iv, aad = aad)!!
        assertEquals("secret", EncryptionHelper.decrypt(ct, k, iv, aad = aad, allowLegacyCbc = false))
        assertNull(EncryptionHelper.decrypt(ct, k, iv, aad = wrongAad, allowLegacyCbc = false))

        // Truncated GCM1 (< 12 IV + 16 tag = 28B) rejected
        val truncatedB64 = "GCM1:" + Base64.getEncoder().encodeToString(ByteArray(20))
        assertNull(EncryptionHelper.decrypt(truncatedB64, k, iv, allowLegacyCbc = false))
        val truncatedBytes = "GCM1:".toByteArray(Charsets.US_ASCII) + ByteArray(20)
        assertNull(EncryptionHelper.decrypt(truncatedBytes, k, iv, allowLegacyCbc = false))

        // CBC downgrade rejected when allowLegacyCbc = false
        val cbcCipher = Cipher.getInstance("AES/CBC/PKCS5Padding").apply {
            init(Cipher.ENCRYPT_MODE, SecretKeySpec(ByteArray(32) { (it + 1).toByte() }, "AES"), IvParameterSpec(ByteArray(16) { (it + 2).toByte() }))
        }
        val legacyCbcBytes = cbcCipher.doFinal("legacy".toByteArray(Charsets.UTF_8))
        val legacyCbcB64 = Base64.getEncoder().encodeToString(legacyCbcBytes)
        assertEquals("legacy", EncryptionHelper.decrypt(legacyCbcB64, k, iv, allowLegacyCbc = true))
        assertNull(EncryptionHelper.decrypt(legacyCbcB64, k, iv, allowLegacyCbc = false))

        // CTR1 / CBC stream downgrade rejected when allowLegacyUnauthenticated = false
        val fakeCtr1Stream = "CTR1".toByteArray(Charsets.US_ASCII) + ByteArray(32) { 0x55 }
        assertThrows(SecurityException::class.java) {
            EncryptionHelper.decryptStream(
                ByteArrayInputStream(fakeCtr1Stream),
                ByteArrayOutputStream(),
                k,
                iv,
                allowLegacyUnauthenticated = false
            )
        }
        assertThrows(SecurityException::class.java) {
            EncryptionHelper.decryptStream(
                ByteArrayInputStream(legacyCbcBytes),
                ByteArrayOutputStream(),
                k,
                iv,
                allowLegacyUnauthenticated = false
            )
        }

        // PAD1 corrupt length fails closed & blockSize <= 0 rejected
        val badPad = "PAD1".toByteArray(Charsets.US_ASCII) + byteArrayOf(0x01, 0x00, 0x00, 0x00) + ByteArray(16)
        assertThrows(IllegalArgumentException::class.java) {
            EncryptionHelper.removePadding(badPad)
        }
        assertThrows(IllegalArgumentException::class.java) {
            EncryptionHelper.applyPadding(byteArrayOf(1, 2, 3), blockSize = 0)
        }
    }

    @Test
    fun safeBase64_rejectsNonCanonicalTrailingBits() {
        assertThrows(IllegalArgumentException::class.java) { SafeBase64.decodeStandard("AB==") }
        assertThrows(IllegalArgumentException::class.java) { SafeBase64.decodeStandard("AAB=") }
        assertThrows(IllegalArgumentException::class.java) { SafeBase64.decodeUrlSafe("AB") }
        assertThrows(IllegalArgumentException::class.java) { SafeBase64.decodeUrlSafe("AAB") }
        assertArrayEquals(byteArrayOf(0), SafeBase64.decodeStandard("AA=="))
        assertArrayEquals(byteArrayOf(0), SafeBase64.decodeUrlSafe("AA"))
    }

    @Test
    fun doubleRatchet_quarantinesCorruptExtractsSidAndCapsX3dhHeader() {
        val alice = UserEnv(51)
        val bob = UserEnv(52)
        val bobUpload = run {
            bob.activate()
            val b = IdentityKeyManager.ensureLocalBundle(userId = bob.userId)
            IdentityKeyManager.RemotePreKeyBundle(
                userId = b.userId,
                ikSignPubB64 = b.ikSignPubB64,
                ikDhPubB64 = b.ikDhPubB64,
                ikDhSigB64 = b.ikDhSigB64,
                ikDhSigV2B64 = b.ikDhSigV2B64,
                spkId = b.spkId,
                spkPubB64 = b.spkPubB64,
                spkSigB64 = b.spkSigB64,
                spkCreatedAt = b.spkCreatedAt
            )
        }

        alice.activate()
        val alias = DoubleRatchetHelper.pairwiseSessionKey(bob.userId)
        assertNotNull(X3dhHelper.initiateSession(alice.userId, bobUpload, alias))
        val expectedSid = DoubleRatchetHelper.getSessionMeta(alias)!!.sessionId

        val messages = (0..11).map { DoubleRatchetHelper.encryptMessage(alias, "msg-$it")!! }
        assertEquals(expectedSid, DoubleRatchetHelper.extractSessionId(messages[0]))
        assertNotNull(DoubleRatchetHelper.extractX3dhInitHeader(messages[0]))
        // x3dh header capped after ns >= 10
        assertNull(DoubleRatchetHelper.extractX3dhInitHeader(messages[11]))

        // Corrupt session gets quarantined before removal
        val badKey = "pw_corrupt_test"
        val badHash = DoubleRatchetHelper.sha256Hex(badKey)
        alice.drStorage.saveSessionJson(badHash, "{bad-json")
        assertFalse(DoubleRatchetHelper.hasActiveSession(badKey))
        assertNull(alice.drStorage.loadSessionJson(badHash))
        assertEquals("{bad-json", alice.drStorage.quarantined[badHash])
    }

    @Test
    fun opkPendingBatch_reusesSameBatchWithoutUnboundedGrowth() {
        val env = UserEnv(61)
        env.activate()

        val initial = IdentityKeyManager.ensureLocalBundle(userId = env.userId)
        assertEquals(50, IdentityKeyManager.getLocalOneTimePreKeyCount(env.userId))
        assertTrue(initial.oneTimePreKeys.first().opkId < Int.MAX_VALUE - 500_000_000)

        // Simulate repeated failed uploadPrekeys when serverCount = 5
        val batch1 = IdentityKeyManager.getOrCreatePendingOpkBatch(env.userId, serverCount = 5)
        assertEquals(45, batch1.size)
        val countAfterBatch1 = IdentityKeyManager.getLocalOneTimePreKeyCount(env.userId)

        val batch2 = IdentityKeyManager.getOrCreatePendingOpkBatch(env.userId, serverCount = 5)
        val batch3 = IdentityKeyManager.getOrCreatePendingOpkBatch(env.userId, serverCount = 5)
        assertEquals(batch1.map { it.opkId }, batch2.map { it.opkId })
        assertEquals(batch1.map { it.opkId }, batch3.map { it.opkId })
        assertEquals(countAfterBatch1, IdentityKeyManager.getLocalOneTimePreKeyCount(env.userId))

        // After confirmed upload success, pending batch clears cleanly
        IdentityKeyManager.markPendingOpkBatchUploaded(env.userId, batch1.map { it.opkId })
        assertTrue(IdentityKeyManager.getOrCreatePendingOpkBatch(env.userId, serverCount = 50).isEmpty())
    }

    @Test
    fun tofuRejectedKeyDenylist_blocksOldIdentityEvenWithFutureTimestamp() {
        val aliceOld = UserEnv(71)
        val aliceNew = UserEnv(71)
        val bob = UserEnv(72)

        aliceOld.activate()
        val idOld = IdentityKeyManager.ensureLocalIdentity(userId = 71)
        aliceNew.activate()
        val idNew = IdentityKeyManager.ensureLocalIdentity(userId = 71)

        bob.activate()
        IdentityKeyManager.ensureLocalBundle(userId = 72)
        val bobSpk = IdentityKeyManager.getCurrentSignedPreKey(72)!!

        IdentityKeyManager.evaluateOrPinIdentity(71, idOld.ikSignPubB64, idOld.ikDhPubB64)
        val changed = IdentityKeyManager.evaluateOrPinIdentity(71, idNew.ikSignPubB64, idNew.ikDhPubB64)
        assertEquals(TrustedIdentityEntity.STATE_KEY_CHANGED, changed.trustState)

        IdentityKeyManager.confirmVerifiedIdentity(71, idNew.ikSignPubB64, idNew.ikDhPubB64)
        assertTrue(IdentityKeyManager.isRejectedPeerIdentity(peerUserId = 71, ikSignPubB64 = idOld.ikSignPubB64, ikDhPubB64 = idOld.ikDhPubB64))
        assertFalse(IdentityKeyManager.isRejectedPeerIdentity(peerUserId = 71, ikSignPubB64 = idNew.ikSignPubB64, ikDhPubB64 = idNew.ikDhPubB64))

        // Old key with future clock-skew timestamp must STILL be rejected!
        val ek = EcdhHelper.generateKeyPair()!!
        val skewedOldHeader = X3dhHelper.X3dhInitHeader(
            ver = 2,
            ikSignA = idOld.ikSignPubB64,
            ikDhA = idOld.ikDhPubB64,
            ikDhSigA = idOld.ikDhSigB64,
            ikDhSigV2A = idOld.ikDhSigV2B64,
            ekA = ek.second,
            spkIdB = bobSpk.spkId,
            ts = System.currentTimeMillis() + 86_400_000L
        )
        assertNull(X3dhHelper.acceptSession(72, 71, skewedOldHeader))
        assertEquals(idNew.ikSignPubB64, IdentityKeyManager.getTrustedIdentity(peerUserId = 71)?.ikSignPubB64)
    }

    @Test
    fun ecdhHelper_rejectsNonSecp256r1CurveAndDistBackoffScales() {
        val kpg = KeyPairGenerator.getInstance("EC")
        kpg.initialize(ECGenParameterSpec("secp384r1"))
        val p384 = kpg.generateKeyPair()
        val p384Pub = Base64.getEncoder().encodeToString(p384.public.encoded)
        val p384Priv = Base64.getEncoder().encodeToString(p384.private.encoded)
        val p256 = EcdhHelper.generateKeyPair()!!

        assertFalse(EcdhHelper.isValidP256PublicKey(p384Pub))
        assertFalse(EcdhHelper.isValidP256PrivateKey(p384Priv))
        assertNull(EcdhHelper.computeRawSharedSecret(p256.first, p384Pub))
        assertNull(EcdhHelper.signData(p384Priv, byteArrayOf(1, 2, 3)))
        assertFalse(EcdhHelper.verifySignature(p384Pub, byteArrayOf(1, 2, 3), Base64.getEncoder().encodeToString(ByteArray(64))))

        assertEquals(0L, PollingPowerPolicy.computeDistBackoffMs(0))
        assertEquals(15_000L, PollingPowerPolicy.computeDistBackoffMs(1))
        assertEquals(60_000L, PollingPowerPolicy.computeDistBackoffMs(2))
        assertEquals(300_000L, PollingPowerPolicy.computeDistBackoffMs(3))
        assertEquals(900_000L, PollingPowerPolicy.computeDistBackoffMs(4))
        assertEquals(900_000L, PollingPowerPolicy.computeDistBackoffMs(9))
    }

    @Test
    fun clearAllRuntimeCaches_clearsCleanly() {
        E2eeSessionOrchestrator.clearAllRuntimeCaches()
        assertFalse(E2eeSessionOrchestrator.hasServerIdentityMismatch(99999))
    }
}
