package com.lollo1344.cryptionchat

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.util.Log
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.net.URLEncoder
import java.util.concurrent.TimeUnit

sealed class AIGenerationResult {
    data class Success(val bitmap: Bitmap) : AIGenerationResult()
    data class Failure(val message: String) : AIGenerationResult()
}

object AIImageHelper {
    private const val TAG = "AIImageHelper"

    private val client by lazy {
        ApiClient.getExternalHttpClient(appContextOrNull ?: error("context required"))
    }

    @Volatile
    private var appContextOrNull: Context? = null

    private fun getClient(context: Context): OkHttpClient {
        appContextOrNull = context.applicationContext
        return ApiClient.getExternalHttpClient(context.applicationContext).newBuilder()
            .connectTimeout(60, TimeUnit.SECONDS)
            .readTimeout(60, TimeUnit.SECONDS)
            .writeTimeout(60, TimeUnit.SECONDS)
            .build()
    }

    private const val MAX_IMAGE_BYTES = 15L * 1024L * 1024L
    private const val MAX_IMAGE_DIM = 2048

    private fun decodeBoundedBitmap(bytes: ByteArray): Bitmap? {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
        var sample = 1
        while (bounds.outWidth / sample > MAX_IMAGE_DIM || bounds.outHeight / sample > MAX_IMAGE_DIM) {
            sample *= 2
        }
        val opts = BitmapFactory.Options().apply {
            inJustDecodeBounds = false
            inSampleSize = sample
        }
        return BitmapFactory.decodeByteArray(bytes, 0, bytes.size, opts)
    }

    suspend fun generateImage(context: Context, prompt: String): AIGenerationResult = withContext(Dispatchers.IO) {
        try {
            val httpClient = getClient(context)

            // 1. TRADUZIONE AUTOMATICA DALL'ITALIANO ALL'INGLESE
            val englishPrompt = if (java.util.Locale.getDefault().language.equals("it", ignoreCase = true)) translateToEnglish(httpClient, prompt) else prompt

            // 2. MIGLIORAMENTO AUTOMATICO (Prompt Enhancement stile Gemini)
            val enhancedPrompt = "$englishPrompt, masterpiece, highly detailed, stunning wallpaper, best quality, 8k resolution, cinematic lighting, vibrant colors"

            val encodedPrompt = URLEncoder.encode(enhancedPrompt, "UTF-8").replace("+", "%20")
            val seed = (100000000..999999999).random()

            val prefs = SecurePrefs.get(context)
            val selectedModel = prefs.getString("pollinations_image_model", "flux_free") ?: "flux_free"
            val apiKey = prefs.getString("pollinations_api_key", "") ?: ""

            val url = if (selectedModel == "flux_free" || apiKey.isBlank()) {
                "https://image.pollinations.ai/prompt/$encodedPrompt?width=1080&height=1920&nologo=true&seed=$seed&model=flux"
            } else {
                "https://gen.pollinations.ai/image/$encodedPrompt?model=$selectedModel&width=1024&height=1024&seed=$seed&key=$apiKey"
            }

            val request = Request.Builder()
                .url(url)
                .header("Cache-Control", "no-cache, no-store, must-revalidate")
                .header("Pragma", "no-cache")
                .header("Expires", "0")
                .get()
                .build()

            httpClient.newCall(request).execute().use { response ->
                if (!response.isSuccessful) {
                    val code = response.code
                    val bodyString = response.body?.string() ?: ""
                    Log.e(TAG, "Errore API Immagini: HTTP $code")

                    var serverErrorMessage = context.getString(R.string.ai_no_server_message)
                    try {
                        val json = JSONObject(bodyString)
                        val errorObj = json.optJSONObject("error")
                        if (errorObj != null) {
                            serverErrorMessage = errorObj.optString("message", serverErrorMessage)
                        }
                    } catch (_: Exception) {
                        if (bodyString.isNotBlank()) serverErrorMessage = bodyString.take(200)
                    }

                    val userFriendlyMessage = when (code) {
                        401 -> context.getString(R.string.ai_error_401)
                        402 -> context.getString(R.string.ai_error_402, serverErrorMessage)
                        else -> context.getString(R.string.ai_error_server_http, serverErrorMessage, code)
                    }
                    return@withContext AIGenerationResult.Failure(userFriendlyMessage)
                }

                val body = response.body ?: return@withContext AIGenerationResult.Failure(context.getString(R.string.ai_error_empty_body))
                if (body.contentLength() > MAX_IMAGE_BYTES) {
                    return@withContext AIGenerationResult.Failure(context.getString(R.string.ai_error_decode_image))
                }
                val bytes = body.bytes()
                if (bytes.size.toLong() > MAX_IMAGE_BYTES) {
                    return@withContext AIGenerationResult.Failure(context.getString(R.string.ai_error_decode_image))
                }
                val bitmap = decodeBoundedBitmap(bytes)
                if (bitmap != null) {
                    return@withContext AIGenerationResult.Success(bitmap)
                } else {
                    return@withContext AIGenerationResult.Failure(context.getString(R.string.ai_error_decode_image))
                }
            }
        } catch (e: Exception) {
            Log.e(TAG, "Eccezione generazione immagine (${e.javaClass.simpleName})")
            return@withContext AIGenerationResult.Failure(context.getString(R.string.ai_error_network_contact, e.localizedMessage ?: context.getString(R.string.ai_error_no_connection)))
        }
    }

    /**
     * Usa l'API pubblica e gratuita di MyMemory per tradurre il prompt dall'italiano all'inglese
     * tramite client esterno privo di Authorization Bearer token del backend.
     */
    private fun translateToEnglish(httpClient: OkHttpClient, text: String): String {
        return try {
            val encodedText = URLEncoder.encode(text, "UTF-8")
            val url = "https://api.mymemory.translated.net/get?q=$encodedText&langpair=it|en"

            val request = Request.Builder()
                .url(url)
                .get()
                .build()

            httpClient.newCall(request).execute().use { response ->
                if (response.isSuccessful) {
                    val body = response.body?.string()
                    if (!body.isNullOrEmpty()) {
                        val jsonObject = JSONObject(body)
                        val responseData = jsonObject.optJSONObject("responseData")
                        val translatedText = responseData?.optString("translatedText")
                        if (!translatedText.isNullOrEmpty()) {
                            return translatedText
                        }
                    }
                }
            }
            text
        } catch (e: Exception) {
            Log.e(TAG, "Errore traduzione prompt (${e.javaClass.simpleName})")
            text
        }
    }
}