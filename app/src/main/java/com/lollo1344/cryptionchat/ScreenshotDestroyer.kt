package com.lollo1344.cryptionchat

import android.content.Context
import android.database.ContentObserver
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.MediaStore
import android.util.Log
import android.widget.Toast
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.io.File
import java.util.Locale

object ScreenshotDestroyer {

    private const val TAG = "ScreenshotDestroyer"
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var contentObserver: ContentObserver? = null

    private var onScreenshotDetected: (() -> Unit)? = null

    private val SCREENSHOT_KEYWORDS = listOf(
        "screenshot", "screen_shot", "screen shot",
        "cattura", "schermata", "screencap"
    )

    fun startWatching(context: Context, listener: () -> Unit) {
        this.onScreenshotDetected = listener
        if (contentObserver != null) return

        val appContext = context.applicationContext
        val handler = Handler(Looper.getMainLooper())

        contentObserver = object : ContentObserver(handler) {
            override fun onChange(selfChange: Boolean, uri: Uri?) {
                super.onChange(selfChange, uri)
                if (uri != null) {
                    checkAndDestroyImage(appContext, uri)
                } else {
                    checkAndDestroyImage(appContext, MediaStore.Images.Media.EXTERNAL_CONTENT_URI)
                }
            }
        }

        try {
            appContext.contentResolver.registerContentObserver(
                MediaStore.Images.Media.EXTERNAL_CONTENT_URI,
                true,
                contentObserver!!
            )
            appContext.contentResolver.registerContentObserver(
                MediaStore.Images.Media.INTERNAL_CONTENT_URI,
                true,
                contentObserver!!
            )
        } catch (e: Exception) {
            Log.e(TAG, "Errore avvio observer (${e.javaClass.simpleName})")
        }
    }

    fun stopWatching(context: Context) {
        contentObserver?.let {
            context.applicationContext.contentResolver.unregisterContentObserver(it)
            contentObserver = null
            onScreenshotDetected = null
        }
    }

    private fun isSpecificItemUri(uri: Uri): Boolean {
        return try {
            val lastPathSegment = uri.lastPathSegment
            lastPathSegment != null && lastPathSegment.toLongOrNull() != null
        } catch (_: Exception) {
            false
        }
    }

    internal fun isScreenshotPath(name: String, path: String, relativePath: String): Boolean {
        val nameLower = name.lowercase(Locale.ROOT)
        val pathLower = path.lowercase(Locale.ROOT)
        val relLower = relativePath.lowercase(Locale.ROOT)
        return SCREENSHOT_KEYWORDS.any { nameLower.contains(it) || relLower.contains(it) } ||
            pathLower.contains("/screenshots/") ||
            pathLower.contains("dcim/screenshot") ||
            relLower.contains("screenshots")
    }

    private fun checkAndDestroyImage(context: Context, uri: Uri) {
        val appContext = context.applicationContext
        scope.launch {
            try {
                val isSpecificUri = isSpecificItemUri(uri)
                var targetUri = uri
                var isScreenshotDetected = false
                var resolvedPath: String? = null

                var attempts = 0
                val maxAttempts = 15
                val delayMs = 200L

                while (attempts < maxAttempts) {
                    attempts++

                    val projection = mutableListOf(
                        MediaStore.Images.Media._ID,
                        MediaStore.Images.Media.DISPLAY_NAME,
                        MediaStore.Images.Media.DATE_ADDED,
                        MediaStore.Images.Media.DATA
                    ).apply {
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                            add(MediaStore.Images.Media.IS_PENDING)
                            add(MediaStore.Images.Media.RELATIVE_PATH)
                        }
                    }.toTypedArray()

                    var sortOrder: String? = null
                    var queryUri = targetUri

                    if (!isSpecificUri) {
                        queryUri = MediaStore.Images.Media.EXTERNAL_CONTENT_URI
                        sortOrder = "${MediaStore.Images.Media.DATE_ADDED} DESC LIMIT 1"
                    }

                    appContext.contentResolver.query(
                        queryUri,
                        projection,
                        null,
                        null,
                        sortOrder
                    )?.use { cursor ->
                        if (cursor.moveToFirst()) {
                            val idCol = cursor.getColumnIndex(MediaStore.Images.Media._ID)
                            val dataCol = cursor.getColumnIndex(MediaStore.Images.Media.DATA)
                            val nameCol = cursor.getColumnIndex(MediaStore.Images.Media.DISPLAY_NAME)
                            val dateCol = cursor.getColumnIndex(MediaStore.Images.Media.DATE_ADDED)

                            val id = cursor.getLong(idCol)
                            val path = cursor.getString(dataCol) ?: ""
                            val name = cursor.getString(nameCol) ?: ""
                            val dateAdded = cursor.getLong(dateCol)

                            var isPending = false
                            var relativePath = ""
                            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                                val pendingCol = cursor.getColumnIndex(MediaStore.Images.Media.IS_PENDING)
                                val relativePathCol = cursor.getColumnIndex(MediaStore.Images.Media.RELATIVE_PATH)
                                if (pendingCol != -1) {
                                    isPending = cursor.getInt(pendingCol) == 1
                                }
                                if (relativePathCol != -1) {
                                    relativePath = cursor.getString(relativePathCol) ?: ""
                                }
                            }

                            if (isPending) {
                                delay(delayMs)
                                return@use
                            }

                            val file = File(path)
                            if (!file.exists() || file.length() == 0L) {
                                delay(delayMs)
                                return@use
                            }
                            val size1 = file.length()
                            delay(150L)
                            if (size1 != file.length()) {
                                delay(delayMs)
                                return@use
                            }

                            val currentTime = System.currentTimeMillis() / 1000
                            if (currentTime - dateAdded > 15) {
                                return@launch
                            }

                            if (isScreenshotPath(name, path, relativePath)) {
                                delay(1200L)
                                isScreenshotDetected = true
                                resolvedPath = file.canonicalPath
                                if (!isSpecificUri) {
                                    targetUri = Uri.withAppendedPath(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, id.toString())
                                }
                            }

                            attempts = maxAttempts
                        }
                    }
                    if (attempts < maxAttempts) {
                        delay(delayMs)
                    }
                }

                if (isScreenshotDetected && resolvedPath != null) {
                    onScreenshotDetected?.let { callback ->
                        Handler(Looper.getMainLooper()).post {
                            callback.invoke()
                        }
                    }

                    // Elimina tramite API Android/Java sicure (nessuna interpolazione shell su root/Shizuku)
                    val deleted = destroyFileSafely(appContext, resolvedPath!!, targetUri)
                    if (!deleted) {
                        Log.w(TAG, "Screenshot rilevato ma eliminazione fisica non permessa dal sistema.")
                    }
                }
            } catch (e: Exception) {
                Log.e(TAG, "Errore in checkAndDestroyImage (${e.javaClass.simpleName})")
            }
        }
    }

    private fun destroyFileSafely(context: Context, canonicalPath: String, targetUri: Uri): Boolean {
        var deleted = false
        try {
            val file = File(canonicalPath)
            if (file.exists() && file.isFile) {
                if (file.delete()) {
                    deleted = true
                } else if (file.canWrite()) {
                    file.writeBytes(ByteArray(0))
                    deleted = true
                }
            }
        } catch (e: Exception) {
            Log.e(TAG, "Errore eliminazione standard (${e.javaClass.simpleName})")
        }

        try {
            val rows = context.contentResolver.delete(targetUri, null, null)
            if (rows > 0) deleted = true
        } catch (e: Exception) {
            Log.e(TAG, "Errore rimozione record MediaStore (${e.javaClass.simpleName})")
        }

        try {
            android.media.MediaScannerConnection.scanFile(context, arrayOf(canonicalPath), null, null)
        } catch (_: Exception) {
        }

        if (deleted) {
            Handler(Looper.getMainLooper()).post {
                Toast.makeText(context, context.getString(R.string.screenshot_intercepted_deleted), Toast.LENGTH_LONG).show()
            }
        }
        return deleted
    }
}
