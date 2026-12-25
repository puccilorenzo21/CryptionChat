package com.lollo1344.cryptionchat

import android.content.Context
import android.os.Build
import android.os.Handler
import android.os.Looper
import androidx.appcompat.app.AppCompatActivity
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricManager.Authenticators.BIOMETRIC_STRONG
import androidx.biometric.BiometricManager.Authenticators.BIOMETRIC_WEAK
import androidx.biometric.BiometricManager.Authenticators.DEVICE_CREDENTIAL
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle

object BiometricHelper {

    private fun authenticatorsWithDeviceCredential(): Int {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            BIOMETRIC_STRONG or BIOMETRIC_WEAK or DEVICE_CREDENTIAL
        } else {
            // Su Android 10 (API 29) BIOMETRIC_STRONG | DEVICE_CREDENTIAL non è supportato da PromptInfo
            BIOMETRIC_WEAK or DEVICE_CREDENTIAL
        }
    }

    private fun biometricOnlyAuthenticators(): Int = BIOMETRIC_STRONG or BIOMETRIC_WEAK

    fun canAuthenticate(context: Context): Boolean {
        val biometricManager = BiometricManager.from(context)
        return biometricManager.canAuthenticate(authenticatorsWithDeviceCredential()) == BiometricManager.BIOMETRIC_SUCCESS ||
            biometricManager.canAuthenticate(biometricOnlyAuthenticators()) == BiometricManager.BIOMETRIC_SUCCESS
    }

    fun showBiometricPrompt(
        activity: AppCompatActivity,
        onSuccess: () -> Unit,
        onFailure: () -> Unit,
        onError: (Int, CharSequence) -> Unit
    ) {
        // Controllo preventivo ciclo di vita
        if (!activity.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) {
            onError(BiometricPrompt.ERROR_CANCELED, activity.getString(R.string.biometric_sensor_error))
            return
        }

        val biometricManager = BiometricManager.from(activity)
        val allowDeviceCredential =
            biometricManager.canAuthenticate(authenticatorsWithDeviceCredential()) == BiometricManager.BIOMETRIC_SUCCESS

        val executor = ContextCompat.getMainExecutor(activity)
        val biometricPrompt = BiometricPrompt(activity, executor,
            object : BiometricPrompt.AuthenticationCallback() {
                override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
                    super.onAuthenticationError(errorCode, errString)
                    // Verifica che l'activity sia ancora viva prima di chiamare il callback
                    if (activity.lifecycle.currentState.isAtLeast(Lifecycle.State.CREATED)) {
                        onError(errorCode, errString)
                    }
                }

                override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                    super.onAuthenticationSucceeded(result)
                    if (activity.lifecycle.currentState.isAtLeast(Lifecycle.State.CREATED)) {
                        onSuccess()
                    }
                }

                override fun onAuthenticationFailed() {
                    super.onAuthenticationFailed()
                    if (activity.lifecycle.currentState.isAtLeast(Lifecycle.State.CREATED)) {
                        onFailure()
                    }
                }
            })

        val promptBuilder = BiometricPrompt.PromptInfo.Builder()
            .setTitle(activity.getString(R.string.settings_biometric_login))
            .setSubtitle(activity.getString(R.string.biometric_subtitle))

        if (allowDeviceCredential) {
            // Consente lo sblocco locale con impronta, volto o PIN/sequenza di sistema anche offline o dopo lockout biometrico
            promptBuilder.setAllowedAuthenticators(authenticatorsWithDeviceCredential())
        } else {
            promptBuilder
                .setAllowedAuthenticators(biometricOnlyAuthenticators())
                .setNegativeButtonText(activity.getString(R.string.call_dialog_btn_cancel))
        }

        val promptInfo = promptBuilder.build()

        // Ritardo minimo per garantire il focus finestra senza ostacolare lo sblocco immediato
        Handler(Looper.getMainLooper()).postDelayed({
            if (activity.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED) && !activity.isFinishing && !activity.isDestroyed) {
                try {
                    biometricPrompt.authenticate(promptInfo)
                } catch (e: Exception) {
                    e.printStackTrace()
                    onError(0, activity.getString(R.string.biometric_sensor_error))
                }
            } else {
                onError(BiometricPrompt.ERROR_CANCELED, activity.getString(R.string.biometric_sensor_error))
            }
        }, 80)
    }
}