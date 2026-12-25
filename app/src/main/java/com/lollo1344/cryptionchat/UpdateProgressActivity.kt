package com.lollo1344.cryptionchat

import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.util.Log
import android.view.View
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.FileProvider
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import com.lollo1344.cryptionchat.databinding.ActivityUpdateProgressBinding
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.Protocol
import okhttp3.Request
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.util.Locale
import java.util.concurrent.TimeUnit

class UpdateProgressActivity : BaseActivity() {

    private lateinit var binding: ActivityUpdateProgressBinding
    private var downloadUrl: String? = null
    private var expectedSha256: String? = null
    private var downloadJob: Job? = null

    private val downloadClient by lazy {
        ApiClient.okHttpClient.newBuilder()
            .protocols(listOf(Protocol.HTTP_1_1))
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(30, TimeUnit.SECONDS)
            .writeTimeout(30, TimeUnit.SECONDS)
            .build()
    }

    companion object {
        private const val TAG = "UpdateProgressActivity"
        private const val FINAL_APK_NAME = AutoUpdateManager.UPDATE_FILE_NAME
        private const val TEMP_FILE_NAME = AutoUpdateManager.UPDATE_TMP_FILE_NAME
        private const val MAX_APK_BYTES = 250L * 1024L * 1024L
    }

    private fun getUpdatesDir(context: Context): File {
        return File(context.filesDir, AutoUpdateManager.UPDATES_SUBDIR).apply {
            if (!exists()) mkdirs()
        }
    }

    private val installPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            if (packageManager.canRequestPackageInstalls()) {
                Toast.makeText(this, getString(R.string.update_perm_granted), Toast.LENGTH_SHORT).show()
                installApk(this)
            } else {
                Toast.makeText(this, getString(R.string.update_perm_denied), Toast.LENGTH_LONG).show()
            }
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (isBlocked || isFinishing) return
        binding = ActivityUpdateProgressBinding.inflate(layoutInflater)
        setContentView(binding.root)

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                Toast.makeText(this@UpdateProgressActivity, getString(R.string.update_in_progress_wait), Toast.LENGTH_SHORT).show()
            }
        })

        val candidateUrl = intent.getStringExtra("DOWNLOAD_URL")
        expectedSha256 = intent.getStringExtra("EXPECTED_SHA256")?.trim()?.takeIf {
            it.matches(Regex("^[0-9a-fA-F]{64}$"))
        }

        // Consenti esclusivamente download HTTPS dall'origine del backend CryptionChat
        if (candidateUrl.isNullOrEmpty() || !AutoUpdateManager.isAllowedUpdateUrl(candidateUrl)) {
            Toast.makeText(this, getString(R.string.update_invalid_url), Toast.LENGTH_LONG).show()
            finish()
            return
        }
        downloadUrl = candidateUrl

        if (downloadJob?.isActive != true) {
            startDownload(downloadUrl!!)
        }
    }

    private fun startDownload(url: String) {
        if (!AutoUpdateManager.isAllowedUpdateUrl(url)) {
            updateUiForFailed(getString(R.string.update_invalid_url))
            return
        }
        binding.updateIcon.setImageResource(R.drawable.ic_file_download)
        binding.updateTitleText.text = getString(R.string.update_title)
        binding.updateStatusText.text = getString(R.string.update_wait_message)
        binding.progressContainer.visibility = View.VISIBLE
        binding.installButton.visibility = View.GONE
        binding.retryButton.visibility = View.GONE
        binding.updateProgressBar.isIndeterminate = true
        binding.progressStatsText.text = getString(R.string.update_connecting_server)

        val updatesDir = getUpdatesDir(this)
        val finalApkFile = File(updatesDir, FINAL_APK_NAME)
        val tempFile = File(updatesDir, TEMP_FILE_NAME)

        if (finalApkFile.exists()) finalApkFile.delete()
        if (tempFile.exists()) tempFile.delete()

        downloadJob = CoroutineScope(Dispatchers.IO).launch {
            var downloadedBytes = 0L
            var totalBytes = -1L
            var success = false
            var attempts = 0
            val maxAttempts = 3
            var lastException: Exception? = null

            if (expectedSha256.isNullOrBlank()) {
                val manifestName = if (url.contains("pre_release", ignoreCase = true)) "beta_update.json" else "update.json"
                val rawManifest = ApiClient.fetchUrlAsString("${ApiClient.BASE_URL}$manifestName?t=${System.currentTimeMillis()}")
                val abi = if (url.contains("armeabi-v7a")) "armeabi-v7a" else "arm64-v8a"
                expectedSha256 = AutoUpdateManager.extractExpectedSha256ForAbi(rawManifest, abi)
            }

            while (attempts < maxAttempts && !success && isActive) {
                attempts++
                try {
                    val request = Request.Builder()
                        .url(url)
                        .header("Connection", "close")
                        .header("Cache-Control", "no-cache")
                        .build()

                    downloadClient.newCall(request).execute().use { response ->
                        if (!response.isSuccessful) throw IOException(getString(R.string.update_server_http_error, response.code))

                        val body = response.body ?: throw IOException(getString(R.string.update_empty_body))
                        totalBytes = body.contentLength()
                        if (totalBytes > MAX_APK_BYTES) {
                            throw IOException("APK size limit exceeded")
                        }
                        downloadedBytes = 0

                        body.byteStream().use { input ->
                            FileOutputStream(tempFile).use { output ->
                                val buffer = ByteArray(64 * 1024)
                                var bytesRead = input.read(buffer)
                                var lastUpdate = System.currentTimeMillis()

                                while (bytesRead >= 0 && isActive) {
                                    downloadedBytes += bytesRead
                                    if (downloadedBytes > MAX_APK_BYTES) {
                                        throw IOException("APK size limit exceeded")
                                    }
                                    output.write(buffer, 0, bytesRead)

                                    val now = System.currentTimeMillis()
                                    if (now - lastUpdate > 200 || downloadedBytes == totalBytes) {
                                        lastUpdate = now
                                        val d = downloadedBytes
                                        val t = totalBytes
                                        withContext(Dispatchers.Main) { updateProgressUI(d, t) }
                                    }
                                    bytesRead = input.read(buffer)
                                }
                            }
                        }
                    }

                    if (totalBytes > 0 && downloadedBytes == totalBytes) {
                        if (!verifyDownloadedApkMetadataAndIntegrity(this@UpdateProgressActivity, tempFile, expectedSha256)) {
                            PanicHelper.secureDelete(tempFile)
                            throw SecurityException(getString(R.string.update_sig_error_status))
                        }
                        if (tempFile.renameTo(finalApkFile)) {
                            success = true
                        } else {
                            throw IOException(getString(R.string.update_rename_failed))
                        }
                    } else {
                        throw IOException(getString(R.string.update_download_interrupted, downloadedBytes, totalBytes))
                    }
                } catch (e: Exception) {
                    lastException = e
                    Log.e(TAG, "Tentativo $attempts fallito (${e.javaClass.simpleName})")
                    if (tempFile.exists()) tempFile.delete()

                    if (e is SecurityException || attempts >= maxAttempts) {
                        BugReporter.sendAutoReport(
                            context = this@UpdateProgressActivity,
                            errorTag = "DOWNLOAD_APK_FAILED",
                            message = "Fallito download APK dopo $attempts tentativi ($downloadedBytes / $totalBytes).",
                            throwable = lastException
                        )
                        withContext(Dispatchers.Main) {
                            updateUiForFailed(e.message ?: getString(R.string.update_unstable_connection))
                        }
                        return@launch
                    }
                    delay(1000)
                }
            }

            if (success && isActive) {
                withContext(Dispatchers.Main) {
                    val betaUpdateId = intent.getLongExtra("BETA_UPDATE_ID", 0L)
                    if (betaUpdateId > 0L) {
                        SecurePrefs.get(this@UpdateProgressActivity).edit().putLong("last_beta_update_id", betaUpdateId).apply()
                    }
                    updateUiForCompleted()
                    checkPermissionAndInstall()
                }
            }
        }
    }

    private fun updateProgressUI(downloadedBytes: Long, totalBytes: Long) {
        if (totalBytes > 0) {
            val progress = (downloadedBytes * 100 / totalBytes).toInt()
            binding.updateProgressBar.isIndeterminate = false
            binding.updateProgressBar.progress = progress
            val downloadedMb = String.format(Locale.getDefault(), "%.1f", downloadedBytes / 1048576.0)
            val totalMb = String.format(Locale.getDefault(), "%.1f", totalBytes / 1048576.0)
            binding.progressStatsText.text = getString(R.string.update_progress_stats, downloadedMb, totalMb, progress)
        } else {
            binding.updateProgressBar.isIndeterminate = true
            val downloadedMb = String.format(Locale.getDefault(), "%.1f", downloadedBytes / 1048576.0)
            binding.progressStatsText.text = getString(R.string.update_downloaded_mb, downloadedMb)
        }
    }

    private fun updateUiForCompleted() {
        binding.updateIcon.setImageResource(R.drawable.ic_check_circle)
        binding.updateProgressBar.progress = 100
        binding.updateProgressBar.isIndeterminate = false
        binding.updateStatusText.text = getString(R.string.update_completed)
        binding.progressStatsText.visibility = View.GONE

        binding.installButton.visibility = View.VISIBLE
        binding.installButton.text = getString(R.string.update_install_btn)
        binding.installButton.isEnabled = true

        binding.installButton.setOnClickListener {
            checkPermissionAndInstall()
        }
    }

    private fun updateUiForFailed(errorMessage: String) {
        binding.updateIcon.setImageResource(R.drawable.ic_error)
        binding.progressContainer.visibility = View.GONE
        binding.updateStatusText.text = getString(R.string.update_failed_reason, errorMessage)
        binding.retryButton.visibility = View.VISIBLE
        binding.retryButton.setOnClickListener {
            downloadUrl?.let { url -> startDownload(url) }
        }
    }

    private fun checkPermissionAndInstall() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            if (!packageManager.canRequestPackageInstalls()) {
                MaterialAlertDialogBuilder(this)
                    .setTitle(getString(R.string.install_permission_title))
                    .setMessage(getString(R.string.install_permission_message))
                    .setCancelable(false)
                    .setPositiveButton(getString(R.string.settings_go_to)) { _, _ ->
                        try {
                            val intent = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES).apply {
                                data = Uri.parse("package:$packageName")
                            }
                            installPermissionLauncher.launch(intent)
                        } catch (_: Exception) {
                            val intent = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES)
                            installPermissionLauncher.launch(intent)
                        }
                    }
                    .setNegativeButton(getString(R.string.call_dialog_btn_cancel), null)
                    .show()
                return
            }
        }
        installApk(this)
    }

    private fun verifyDownloadedApkMetadataAndIntegrity(context: Context, apkFile: File, expectedSha: String?): Boolean {
        val pm = context.packageManager
        val archiveInfo = pm.getPackageArchiveInfo(apkFile.absolutePath, 0) ?: return false
        if (archiveInfo.packageName != context.packageName) {
            Log.e(TAG, "PackageName APK non corrispondente.")
            return false
        }
        val installedVC = AutoUpdateManager.getAppVersionCode(context)
        val archiveVC = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            archiveInfo.longVersionCode
        } else {
            @Suppress("DEPRECATION")
            archiveInfo.versionCode.toLong()
        }
        if (archiveVC < installedVC) {
            Log.e(TAG, "Tentativo di downgrade APK bloccato ($archiveVC < $installedVC).")
            return false
        }
        if (!AutoUpdateManager.matchesExpectedSha256(apkFile, expectedSha)) {
            Log.e(TAG, "Checksum SHA-256 APK non corrispondente.")
            return false
        }
        return verifyApkSignature(context, apkFile)
    }

    private fun verifyApkSignature(context: Context, apkFile: File): Boolean {
        return try {
            val pm = context.packageManager

            val installedSignatures = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                val packageInfo = pm.getPackageInfo(context.packageName, PackageManager.GET_SIGNING_CERTIFICATES)
                val signingInfo = packageInfo.signingInfo ?: return false
                if (signingInfo.hasMultipleSigners()) {
                    signingInfo.apkContentsSigners.map { it.toByteArray() }
                } else {
                    listOfNotNull(signingInfo.signingCertificateHistory.lastOrNull()?.toByteArray())
                }
            } else {
                @Suppress("DEPRECATION")
                val packageInfo = pm.getPackageInfo(context.packageName, PackageManager.GET_SIGNATURES)
                packageInfo.signatures?.map { it.toByteArray() }
            }

            if (installedSignatures.isNullOrEmpty()) return false

            val archiveSignatures = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                val archiveInfo = pm.getPackageArchiveInfo(apkFile.absolutePath, PackageManager.GET_SIGNING_CERTIFICATES)
                val signingInfo = archiveInfo?.signingInfo ?: return false
                if (signingInfo.hasMultipleSigners()) {
                    signingInfo.apkContentsSigners.map { it.toByteArray() }
                } else {
                    listOfNotNull(signingInfo.signingCertificateHistory.lastOrNull()?.toByteArray())
                }
            } else {
                @Suppress("DEPRECATION")
                val archiveInfo = pm.getPackageArchiveInfo(apkFile.absolutePath, PackageManager.GET_SIGNATURES)
                archiveInfo?.signatures?.map { it.toByteArray() }
            }

            if (archiveSignatures.isNullOrEmpty()) return false

            archiveSignatures.any { archiveSig ->
                installedSignatures.any { installedSig -> archiveSig.contentEquals(installedSig) }
            }
        } catch (e: Exception) {
            Log.e(TAG, "Errore durante la verifica della firma APK (${e.javaClass.simpleName})")
            false
        }
    }

    private fun installApk(context: Context) {
        val apkFile = File(getUpdatesDir(context), FINAL_APK_NAME)
        if (!apkFile.exists() || apkFile.length() == 0L) {
            Toast.makeText(context, context.getString(R.string.update_apk_missing_toast), Toast.LENGTH_LONG).show()
            updateUiForFailed(context.getString(R.string.update_apk_missing))
            return
        }

        if (!verifyDownloadedApkMetadataAndIntegrity(context, apkFile, expectedSha256)) {
            PanicHelper.secureDelete(apkFile)
            Toast.makeText(context, context.getString(R.string.update_sig_error_toast), Toast.LENGTH_LONG).show()
            updateUiForFailed(context.getString(R.string.update_sig_error_status))
            return
        }

        val contentUri = FileProvider.getUriForFile(context, "${context.packageName}.provider", apkFile)
        val installIntent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(contentUri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }

        try {
            context.startActivity(installIntent)
        } catch (_: Exception) {
            Toast.makeText(context, context.getString(R.string.update_install_start_failed), Toast.LENGTH_LONG).show()
        }
    }

    override fun onDestroy() {
        super.onDestroy()
        downloadJob?.cancel()
    }
}
