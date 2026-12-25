package com.lollo1344.cryptionchat

import okhttp3.HttpUrl.Companion.toHttpUrl
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.io.FileOutputStream
import java.security.MessageDigest
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

class AppSecurityHardeningUnitTest {

    @get:Rule
    val tempFolder = TemporaryFolder()

    @Test
    fun apiClient_originGuard_attachesBearerOnlyToBackend() {
        val backendApi = "https://your-server.example.com/CryptionChat/api.php".toHttpUrl()
        val backendDownload = "https://your-server.example.com/CryptionChat/download.php?file_id=1".toHttpUrl()
        val sameHostOtherPath = "https://your-server.example.com/other/endpoint.php".toHttpUrl()
        val httpDowngrade = "http://your-server.example.com/CryptionChat/api.php".toHttpUrl()
        val evilSubdomain = "https://your-server.example.com.evil.example/CryptionChat/api.php".toHttpUrl()
        val metered = "https://lollo2.metered.live/api/v1/turn/credentials".toHttpUrl()
        val pollinations = "https://gen.pollinations.ai/account/profile".toHttpUrl()
        val huggingFace = "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.bin".toHttpUrl()

        assertTrue(ApiClient.shouldAttachAuthHeader(backendApi, "tok"))
        assertTrue(ApiClient.shouldAttachAuthHeader(backendDownload, "tok"))
        assertFalse(ApiClient.shouldAttachAuthHeader(backendApi, ""))
        assertFalse(ApiClient.shouldAttachAuthHeader(sameHostOtherPath, "tok"))
        assertFalse(ApiClient.shouldAttachAuthHeader(httpDowngrade, "tok"))
        assertFalse(ApiClient.shouldAttachAuthHeader(evilSubdomain, "tok"))
        assertFalse(ApiClient.shouldAttachAuthHeader(metered, "tok"))
        assertFalse(ApiClient.shouldAttachAuthHeader(pollinations, "tok"))
        assertFalse(ApiClient.shouldAttachAuthHeader(huggingFace, "tok"))
    }

    @Test
    fun audioTranscriber_zipSlip_isBlocked() {
        val root = tempFolder.newFolder("models")
        val zipFile = tempFolder.newFile("evil.zip")
        ZipOutputStream(FileOutputStream(zipFile)).use { zos ->
            zos.putNextEntry(ZipEntry("../../escaped.txt"))
            zos.write("pwn".toByteArray())
            zos.closeEntry()
        }

        var blocked = false
        try {
            AudioTranscriber.unzipModel(zipFile, root)
        } catch (_: SecurityException) {
            blocked = true
        }
        assertTrue(blocked)
        assertFalse(File(tempFolder.root, "escaped.txt").exists())
    }

    @Test
    fun audioTranscriber_resolveSafeZipEntryFile_allowsNormalNestedEntry() {
        val root = tempFolder.newFolder("safe_models")
        val resolved = AudioTranscriber.resolveSafeZipEntryFile(root, "vosk-model/am/final.mdl")
        assertTrue(resolved.canonicalPath.startsWith(root.canonicalPath + File.separator))
    }

    @Test
    fun audioTranscriber_ggmlAndZipMagicValidation() {
        val ggml = tempFolder.newFile("ok.bin")
        ggml.writeBytes(byteArrayOf(0x6c, 0x6d, 0x67, 0x67) + ByteArray(32))
        assertTrue(AudioTranscriber.hasValidGgmlMagic(ggml))

        val bad = tempFolder.newFile("bad.bin")
        bad.writeBytes("<html>404</html>".toByteArray())
        assertFalse(AudioTranscriber.hasValidGgmlMagic(bad))
        assertFalse(AudioTranscriber.hasValidZipMagic(bad))
    }

    @Test
    fun panicHelper_pbkdf2AndLegacyVerification_andExactRemoteKillParsing() {
        val hashed = PanicHelper.hashSecretPbkdf2("MyPanic!99")
        assertTrue(hashed.startsWith("PBKDF2:"))
        assertTrue(PanicHelper.verifyStoredSecret("MyPanic!99", hashed))
        assertFalse(PanicHelper.verifyStoredSecret("mypanic!99", hashed))
        assertFalse(PanicHelper.verifyStoredSecret("wrong", hashed))

        val legacyMd = MessageDigest.getInstance("SHA-256")
            .digest("CryptionChat-Panic-v1:oldcode".toByteArray(Charsets.UTF_8))
            .joinToString("") { "%02x".format(it) }
        assertTrue(PanicHelper.verifyStoredSecret("oldcode", "SHA256:$legacyMd"))
        assertFalse(PanicHelper.verifyStoredSecret("OLDCODE", "SHA256:$legacyMd"))

        val killHash = PanicHelper.hashSecretPbkdf2("KillPhrase42")
        assertEquals("", PanicHelper.parseRemoteKillSuffix("KillPhrase42", killHash, senderUserId = 2, myUserId = 1))
        assertEquals("/off", PanicHelper.parseRemoteKillSuffix("KillPhrase42 /off", killHash, senderUserId = 2, myUserId = 1))
        assertEquals("/reboot", PanicHelper.parseRemoteKillSuffix("KillPhrase42 /reboot", killHash, senderUserId = 2, myUserId = 1))
        assertEquals("/uninstall", PanicHelper.parseRemoteKillSuffix("KillPhrase42 /uninstall", killHash, senderUserId = 2, myUserId = 1))
        // Self-sent message must never trigger
        assertNull(PanicHelper.parseRemoteKillSuffix("KillPhrase42", killHash, senderUserId = 1, myUserId = 1))
        // Case-sensitive exact check
        assertNull(PanicHelper.parseRemoteKillSuffix("killphrase42", killHash, senderUserId = 2, myUserId = 1))
        // Extra trailing text must not match
        assertNull(PanicHelper.parseRemoteKillSuffix("KillPhrase42 hello world", killHash, senderUserId = 2, myUserId = 1))
    }

    @Test
    fun autoUpdate_urlAndSha256Validation() {
        assertTrue(AutoUpdateManager.isAllowedUpdateUrl("https://your-server.example.com/CryptionChat/app-arm64-v8a-pre_release.apk"))
        assertFalse(AutoUpdateManager.isAllowedUpdateUrl("https://evil.example/app.apk"))
        assertFalse(AutoUpdateManager.isAllowedUpdateUrl("http://your-server.example.com/CryptionChat/app.apk"))

        val apk = tempFolder.newFile("fake.apk")
        apk.writeBytes("sample-apk-content".toByteArray())
        val expected = AutoUpdateManager.computeFileSha256Hex(apk)
        assertTrue(AutoUpdateManager.matchesExpectedSha256(apk, expected))
        assertFalse(AutoUpdateManager.matchesExpectedSha256(apk, "0".repeat(64)))
        assertFalse(AutoUpdateManager.matchesExpectedSha256(apk, "not-a-hash"))

        val manifest = """{"expectedSha256_arm64-v8a":"$expected"}"""
        assertEquals(expected, AutoUpdateManager.extractExpectedSha256ForAbi(manifest, "arm64-v8a"))
        assertNull(AutoUpdateManager.extractExpectedSha256ForAbi(manifest, "armeabi-v7a"))
    }

    @Test
    fun changelogHtmlFormatter_stripsNestedScriptsAndUntrustedLinks() {
        val nasty = "<scr<script>ipt>alert(1)</scr</script>ipt><img src=x onerror=alert(1)><b>OK</b>"
        val cleaned = ChangelogHtmlFormatter.prepareForAndroidHtml(nasty)
        assertFalse(cleaned.contains("<script", ignoreCase = true))
        assertFalse(cleaned.contains("<img", ignoreCase = true))
        assertFalse(cleaned.contains("onerror=", ignoreCase = true))
        assertTrue(cleaned.contains("<b>OK</b>"))

        val escaped = AutoUpdateManager.formatChangelogForHtml("• <a href=\"https://evil.example\">click</a>")
        assertFalse(escaped.contains("<a href=\"https://evil.example\">"))
        assertTrue(escaped.contains("&lt;a href="))

        assertTrue(ChangelogHtmlFormatter.isAllowedLinkUrl("https://your-server.example.com/CryptionChat/changelog.html"))
        assertTrue(ChangelogHtmlFormatter.isAllowedLinkUrl("https://github.com/puccilorenzo21/CryptionChat"))
        assertFalse(ChangelogHtmlFormatter.isAllowedLinkUrl("https://evil.example/phish"))
        assertFalse(ChangelogHtmlFormatter.isAllowedLinkUrl("javascript:alert(1)"))
        assertFalse(ChangelogHtmlFormatter.isAllowedLinkUrl("intent://foo"))
        assertFalse(ChangelogHtmlFormatter.isAllowedLinkUrl("http://your-server.example.com/CryptionChat/"))
    }

    @Test
    fun screenshotDestroyer_ignoresGenericCapturePhotos() {
        assertTrue(ScreenshotDestroyer.isScreenshotPath("Screenshot_2026.png", "/storage/emulated/0/Pictures/Screenshots/Screenshot_2026.png", "Pictures/Screenshots/"))
        assertFalse(ScreenshotDestroyer.isScreenshotPath("vacation_capture_01.jpg", "/storage/emulated/0/DCIM/Camera/vacation_capture_01.jpg", "DCIM/Camera/"))
        assertFalse(ScreenshotDestroyer.isScreenshotPath("snapshot_dog.jpg", "/storage/emulated/0/DCIM/Camera/snapshot_dog.jpg", "DCIM/Camera/"))
    }

    @Test
    fun baseActivityAndManifestHelpers_smokeCheck() {
        assertNotNull(ApiClient.BASE_URL)
        assertTrue(ApiClient.BASE_URL.startsWith("https://"))
    }
}
