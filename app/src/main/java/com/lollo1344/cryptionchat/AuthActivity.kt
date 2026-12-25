package com.lollo1344.cryptionchat

import android.content.Intent
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.View
import com.lollo1344.cryptionchat.databinding.ActivityAuthBinding

class AuthActivity : BaseActivity() {

    private lateinit var binding: ActivityAuthBinding
    private val uiHandler = Handler(Looper.getMainLooper())
    private var isBiometricPromptInFlight = false
    private var autoPromptRunnable: Runnable? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        if (CallManager.isActive) {
            val intent = Intent(this, CallActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP
            }
            startActivity(intent)
            finish()
            return
        }

        binding = ActivityAuthBinding.inflate(layoutInflater)
        setContentView(binding.root)

        if (intent.getBooleanExtra("STOP_SOUND", false)) {
            val stopIntent = Intent(NotificationService.ACTION_STOP_SOUND).setPackage(packageName)
            sendBroadcast(stopIntent)
        }

        setupButtonListeners()
        // Controllo manutenzione asincrono e non bloccante: eseguito solo se c'è rete,
        // così offline o con segnale debole lo sblocco locale resta sempre istantaneo.
        if (getBaseNetworkStatus() != NetworkQualityMonitor.NetworkStatus.DISCONNECTED) {
            checkForMaintenanceModeOnLaunch()
        }
    }

    override fun onResume() {
        super.onResume()

        if (CallManager.isActive) return

        val prefs = SecurePrefs.get(this)
        val userId = prefs.getInt("user_id", -1)
        val biometricEnabled = prefs.getBoolean("biometric_auth_enabled", false)

        if (userId != -1) {
            if (!biometricEnabled || AppLifecycleManager.isAppUnlocked) {
                handleSuccessfulAuth()
                return
            }

            // Utente già autenticato localmente: nascondi Accedi/Registrati (richiedono rete)
            // e mostra solo il pulsante di sblocco locale (impronta/volto/PIN dispositivo).
            binding.buttonGoToLogin.visibility = View.GONE
            binding.buttonGoToRegister.visibility = View.GONE
            binding.buttonBiometricLogin.visibility = View.VISIBLE

            // Fail-closed: se il blocco biometrico e' attivo ma nessun autenticatore di sistema risponde,
            // non sbloccare automaticamente; mostra l'accesso con credenziali.
            if (!BiometricHelper.canAuthenticate(this)) {
                binding.buttonBiometricLogin.visibility = View.GONE
                binding.buttonGoToLogin.visibility = View.VISIBLE
                binding.buttonGoToRegister.visibility = View.GONE
                return
            }

            // TRIGGER AUTOMATICO cancellabile in onPause per evitare prompt duplicati o bloccati
            cancelPendingAutoPrompt()
            if (!isBiometricPromptInFlight) {
                val runnable = Runnable {
                    autoPromptRunnable = null
                    if (!isFinishing && !isDestroyed && !AppLifecycleManager.isAppUnlocked && !isBiometricPromptInFlight) {
                        showBiometricPrompt()
                    }
                }
                autoPromptRunnable = runnable
                uiHandler.postDelayed(runnable, 150)
            }
        } else {
            binding.buttonGoToLogin.visibility = View.VISIBLE
            binding.buttonGoToRegister.visibility = View.VISIBLE
            binding.buttonBiometricLogin.visibility = View.GONE
        }
    }

    override fun onPause() {
        super.onPause()
        cancelPendingAutoPrompt()
    }

    override fun onDestroy() {
        cancelPendingAutoPrompt()
        isBiometricPromptInFlight = false
        super.onDestroy()
    }

    private fun cancelPendingAutoPrompt() {
        autoPromptRunnable?.let { uiHandler.removeCallbacks(it) }
        autoPromptRunnable = null
    }

    private fun setupButtonListeners() {
        binding.buttonGoToLogin.setOnClickListener {
            startActivity(Intent(this, LoginActivity::class.java))
        }
        binding.buttonGoToRegister.setOnClickListener {
            startActivity(Intent(this, RegisterActivity::class.java))
        }
        binding.buttonBiometricLogin.setOnClickListener {
            showBiometricPrompt()
        }
    }

    private fun showBiometricPrompt() {
        if (isFinishing || isDestroyed || AppLifecycleManager.isAppUnlocked) return
        if (!BiometricHelper.canAuthenticate(this)) {
            binding.buttonBiometricLogin.visibility = View.GONE
            binding.buttonGoToLogin.visibility = View.VISIBLE
            return
        }
        if (isBiometricPromptInFlight) return
        isBiometricPromptInFlight = true

        BiometricHelper.showBiometricPrompt(
            activity = this,
            onSuccess = {
                isBiometricPromptInFlight = false
                handleSuccessfulAuth()
            },
            onFailure = {
                // Fallimento (impronta errata), il prompt resta aperto o l'utente può riprovare
            },
            onError = { _, _ ->
                isBiometricPromptInFlight = false
            }
        )
    }

    private fun handleSuccessfulAuth() {
        cancelPendingAutoPrompt()
        isBiometricPromptInFlight = false
        AppLifecycleManager.isAppUnlocked = true

        if (intent.getBooleanExtra("IS_FROM_NOTIFICATION", false)) {
            val chatIntent = Intent(this, ChatActivity::class.java)
            intent.extras?.let { chatIntent.putExtras(it) }
            startActivity(chatIntent)
        } else {
            startActivity(Intent(this, MainActivity::class.java))
        }
        finish()
    }

    private fun checkForMaintenanceModeOnLaunch() {
        val prefs = SecurePrefs.get(this@AuthActivity)
        val userId = prefs.getInt("user_id", -1)
        if (userId == -1) {
            // Non bloccare la schermata di login se l'utente deve ancora accedere
            return
        }

        ApiClient.instance.checkForUpdates(System.currentTimeMillis()).enqueue(object : retrofit2.Callback<UpdateInfoResponse> {
            override fun onResponse(call: retrofit2.Call<UpdateInfoResponse>, response: retrofit2.Response<UpdateInfoResponse>) {
                if (isDestroyed || isFinishing) return
                val updateInfo = response.body() ?: return
                if (updateInfo.maintenanceMode) {
                    val intent = Intent(this@AuthActivity, MaintenanceActivity::class.java).apply {
                        flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK
                        putExtra("MAINTENANCE_MESSAGE", updateInfo.maintenanceMessage)
                    }
                    startActivity(intent)
                    finish()
                }
            }
            override fun onFailure(call: retrofit2.Call<UpdateInfoResponse>, t: Throwable) {}
        })
    }
}