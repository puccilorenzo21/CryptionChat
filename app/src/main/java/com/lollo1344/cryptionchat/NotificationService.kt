package com.lollo1344.cryptionchat

import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.media.AudioAttributes
import android.media.AudioManager
import android.media.MediaPlayer
import android.media.RingtoneManager
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import androidx.localbroadcastmanager.content.LocalBroadcastManager
import com.google.gson.Gson
import kotlinx.coroutines.*
import kotlinx.coroutines.channels.Channel
import java.io.IOException
import java.lang.ref.WeakReference

class NotificationService : Service() {

    private val coroutineExceptionHandler = CoroutineExceptionHandler { _, throwable ->
        Log.e(TAG, "Coroutine del servizio ha catturato un'eccezione non gestita.", throwable)
    }

    private val serviceJob = SupervisorJob()
    private val serviceScope = CoroutineScope(Dispatchers.IO + serviceJob + coroutineExceptionHandler)
    private var pollingJob: Job? = null

    private val gson = Gson()
    private val wakeupSignal = Channel<Unit>(Channel.CONFLATED)

    private var forcedMediaPlayer: MediaPlayer? = null
    private var forcedVibrator: Vibrator? = null

    private val audioStopHandler = Handler(Looper.getMainLooper())
    private val audioStopRunnable = Runnable { stopForcedSound() }

    private var userId: Int = -1
    private var wakeLock: PowerManager.WakeLock? = null
    private var soundWakeLock: PowerManager.WakeLock? = null
    private var connectivityManager: ConnectivityManager? = null
    private var networkCallback: ConnectivityManager.NetworkCallback? = null

    private var currentRingingCallId: Int = -1
    private var lastDistSyncTimeMs: Long = 0L
    private var distNoProgressCount: Int = 0
    private var nextAllowedDistSyncMs: Long = 0L
    private var lastBgUpdateCheckAttemptMs: Long = 0L
    private var currentCallUsername: String? = null
    private var cachedDeviceId: String = ""
    @Volatile private var cachedLastTimestamp: String = DEFAULT_TIMESTAMP
    @Volatile private var cachedLastMessageId: Int = 0
    @Volatile private var cachedLastDistId: Long = 0L
    @Volatile private var cachedLastSyncEventId: Long = 0L
    @Volatile private var lastUnackedDistId: Long = 0L
    @Volatile private var cursorsLoaded: Boolean = false

    @Volatile private var isScreenInteractive: Boolean = true
    @Volatile private var screenOffSinceMs: Long = 0L
    @Volatile private var lastActivityEventMs: Long = 0L
    @Volatile private var isNetworkConnected: Boolean = true
    @Volatile private var hasValidatedNetwork: Boolean = false
    @Volatile private var isCurrentNetworkMeteredOrCellular: Boolean = false
    @Volatile private var isIdlePollAlarmScheduled: Boolean = false
    private var idlePollPendingIntent: PendingIntent? = null
    private var consecutiveErrors: Int = 0

    @Volatile private var inFlightPoll: retrofit2.Call<ApiResponse<UnifiedPollData>>? = null
    @Volatile private var inFlightPollCallId: Int = 0

    private enum class PollOutcome {
        EVENT_RECEIVED,
        EMPTY_TIMEOUT,
        RESTARTED,
        ERROR,
        STOP_SERVICE
    }

    private val actionReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            when (intent?.action) {
                ACTION_STOP_SOUND -> stopForcedSound()
                ACTION_SET_ONGOING_CALL -> {
                    val show = intent.getBooleanExtra("SHOW", false)
                    if (show) {
                        val username = intent.getStringExtra("USERNAME") ?: getString(R.string.unknown_user)
                        updateForegroundState(isCallActive = true, callUsername = username)
                        cancelIdlePollAlarm()
                        wakeupSignal.trySend(Unit)
                    } else {
                        updateForegroundState(isCallActive = false)
                    }
                }
                Intent.ACTION_SCREEN_ON -> {
                    isScreenInteractive = true
                    screenOffSinceMs = 0L
                    consecutiveErrors = 0
                    cancelIdlePollAlarm()
                    wakeupSignal.trySend(Unit)
                }
                Intent.ACTION_SCREEN_OFF -> {
                    isScreenInteractive = false
                    screenOffSinceMs = SystemClock.elapsedRealtime()
                }
                PowerManager.ACTION_POWER_SAVE_MODE_CHANGED -> {
                    wakeupSignal.trySend(Unit)
                }
                PowerManager.ACTION_DEVICE_IDLE_MODE_CHANGED -> {
                    val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
                    if (!pm.isDeviceIdleMode) {
                        cancelIdlePollAlarm()
                        wakeupSignal.trySend(Unit)
                    }
                }
                ACTION_ALARM_WAKE_POLL -> {
                    isIdlePollAlarmScheduled = false
                    // Breve wakeLock solo per garantire il dispatch della richiesta HTTP al risveglio dall'allarme;
                    // viene rilasciato subito prima dell'attesa passiva di rete da 25s.
                    try { wakeLock?.acquire(4_000L) } catch (_: Exception) {}
                    wakeupSignal.trySend(Unit)
                }
            }
        }
    }

    companion object {
        const val NEW_MESSAGE_CHANNEL_ID = "new_message_channel"
        const val MENTION_CHANNEL_ID = "mention_channel_forced_v4"
        const val CALL_CHANNEL_ID = "incoming_call_channel"
        const val SERVICE_CHANNEL_ID = "service_status_channel"
        const val ONGOING_CALL_CHANNEL_ID = "ongoing_call_channel"

        private const val TAG = "NotificationService"
        const val LAST_TIMESTAMP_KEY = "last_notification_timestamp"
        const val LAST_MESSAGE_ID_KEY = "last_notification_message_id"
        private const val DEFAULT_TIMESTAMP = "1970-01-01 00:00:00"

        const val ACTION_NEW_MESSAGE_RECEIVED = "com.lollo1344.cryptionchat.NEW_MESSAGE_RECEIVED"
        const val EXTRA_NEW_MESSAGE_JSON = "extra_new_message_json"

        const val ACTION_STOP_SOUND = "com.lollo1344.cryptionchat.STOP_SOUND"
        const val ACTION_SET_ONGOING_CALL = "com.lollo1344.cryptionchat.SET_ONGOING_CALL"
        const val ACTION_WEBRTC_SIGNALS = "com.lollo1344.cryptionchat.WEBRTC_SIGNALS"
        const val ACTION_CALL_ENDED = "com.lollo1344.cryptionchat.CALL_ENDED"
        private const val ACTION_ALARM_WAKE_POLL = "com.lollo1344.cryptionchat.ACTION_ALARM_WAKE_POLL"

        const val CALL_NOTIFICATION_ID = 12345
        const val MENTION_ALARM_NOTIFICATION_ID = 55555
        private const val POLL_WAKE_REQUEST_CODE = 1002

        const val FOREGROUND_NOTIFICATION_ID = 1

        @Volatile
        private var instanceRef: WeakReference<NotificationService>? = null

        @Volatile
        var activeCallIdForPolling: Int = 0
            set(value) {
                val changed = field != value
                field = value
                if (changed) {
                    instanceRef?.get()?.restartPollForCallChange()
                }
            }

        @Volatile
        var isServiceRunning: Boolean = false
    }

    override fun onCreate() {
        super.onCreate()
        isServiceRunning = true
        instanceRef = WeakReference(this)
        IdentityKeyManager.init(applicationContext)
        X3dhHelper.init(applicationContext)
        SenderKeyHelper.init(applicationContext)
        serviceScope.launch {
            try {
                PendingMessageManager.init(applicationContext)
            } catch (_: Exception) {
            }
        }
        cachedDeviceId = DeviceUtils.getDeviceId(applicationContext)
        createNotificationChannels()

        // Inizializza nello stato di "attesa" senza occupare il microfono
        updateForegroundState(isCallActive = false)

        val powerManager = getSystemService(Context.POWER_SERVICE) as PowerManager
        isScreenInteractive = powerManager.isInteractive
        screenOffSinceMs = if (isScreenInteractive) 0L else SystemClock.elapsedRealtime()
        wakeLock = powerManager.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "CryptionChat:NotificationService:NetworkWakeLock")
        wakeLock?.setReferenceCounted(false)

        soundWakeLock = powerManager.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "CryptionChat:SoundWakeLock")
        soundWakeLock?.setReferenceCounted(false)

        val filter = IntentFilter().apply {
            addAction(ACTION_STOP_SOUND)
            addAction(ACTION_SET_ONGOING_CALL)
            addAction(Intent.ACTION_SCREEN_ON)
            addAction(Intent.ACTION_SCREEN_OFF)
            addAction(PowerManager.ACTION_POWER_SAVE_MODE_CHANGED)
            addAction(PowerManager.ACTION_DEVICE_IDLE_MODE_CHANGED)
            addAction(ACTION_ALARM_WAKE_POLL)
        }

        // Utilizza ContextCompat per registrare il receiver in sicurezza su tutte le versioni Android
        ContextCompat.registerReceiver(
            this,
            actionReceiver,
            filter,
            ContextCompat.RECEIVER_NOT_EXPORTED
        )

        registerNetworkObserver()
    }

    private fun registerNetworkObserver() {
        try {
            val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
            connectivityManager = cm
            refreshNetworkState(cm.getNetworkCapabilities(cm.activeNetwork))
            val cb = object : ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: Network) {
                    refreshNetworkState(cm.getNetworkCapabilities(network))
                }

                override fun onLost(network: Network) {
                    refreshNetworkState(cm.getNetworkCapabilities(cm.activeNetwork))
                }

                override fun onCapabilitiesChanged(network: Network, networkCapabilities: NetworkCapabilities) {
                    refreshNetworkState(networkCapabilities)
                }
            }
            cm.registerDefaultNetworkCallback(cb)
            networkCallback = cb
        } catch (e: Exception) {
            Log.w(TAG, "Impossibile registrare NetworkCallback nel servizio: ${e.message}")
            isNetworkConnected = true
        }
    }

    private fun refreshNetworkState(capabilities: NetworkCapabilities?) {
        val wasConnected = isNetworkConnected
        val hasInternet = capabilities != null &&
            capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
        isNetworkConnected = hasInternet
        isCurrentNetworkMeteredOrCellular = capabilities != null && (
            capabilities.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) ||
                !capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)
            )
        val hadValidated = this.hasValidatedNetwork
        val isValidatedNow = capabilities != null &&
            capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
        this.hasValidatedNetwork = isValidatedNow

        if ((!wasConnected && hasInternet) || (!hadValidated && isValidatedNow)) {
            consecutiveErrors = 0
            cancelIdlePollAlarm()
            wakeupSignal.trySend(Unit)
            // Drena subito a eventi eventuali messaggi/allegati messi in coda mentre si era offline
            if (PendingMessageManager.hasUnsentMessages()) {
                PendingMessageManager.flushFromBackground(applicationContext) { sentAny ->
                    if (sentAny) {
                        LocalBroadcastManager.getInstance(this@NotificationService)
                            .sendBroadcast(Intent(ACTION_NEW_MESSAGE_RECEIVED))
                    }
                }
            }
        } else if (!hasInternet) {
            cancelIdlePollAlarm()
        }
    }

    private fun releaseNetworkWakeLockSafely() {
        try {
            if (wakeLock?.isHeld == true) {
                wakeLock?.release()
            }
        } catch (_: Exception) {}
    }

    private fun getOrCreateIdlePollPendingIntent(): PendingIntent {
        idlePollPendingIntent?.let { return it }
        val intent = Intent(ACTION_ALARM_WAKE_POLL).setPackage(packageName)
        return PendingIntent.getBroadcast(
            this,
            POLL_WAKE_REQUEST_CODE,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        ).also { idlePollPendingIntent = it }
    }

    private fun scheduleIdlePollAlarm(delayMs: Long) {
        try {
            val alarmManager = getSystemService(Context.ALARM_SERVICE) as AlarmManager
            val triggerAt = SystemClock.elapsedRealtime() + delayMs
            alarmManager.setAndAllowWhileIdle(
                AlarmManager.ELAPSED_REALTIME_WAKEUP,
                triggerAt,
                getOrCreateIdlePollPendingIntent()
            )
            isIdlePollAlarmScheduled = true
        } catch (e: Exception) {
            isIdlePollAlarmScheduled = false
            Log.w(TAG, "Impossibile programmare allarme idle poll: ${e.message}")
        }
    }

    private fun cancelIdlePollAlarm(releasePendingIntent: Boolean = false) {
        try {
            val pi = idlePollPendingIntent ?: PendingIntent.getBroadcast(
                this,
                POLL_WAKE_REQUEST_CODE,
                Intent(ACTION_ALARM_WAKE_POLL).setPackage(packageName),
                PendingIntent.FLAG_NO_CREATE or PendingIntent.FLAG_IMMUTABLE
            )
            if (pi != null) {
                if (isIdlePollAlarmScheduled || releasePendingIntent) {
                    val alarmManager = getSystemService(Context.ALARM_SERVICE) as AlarmManager
                    alarmManager.cancel(pi)
                }
                if (releasePendingIntent) {
                    pi.cancel()
                    idlePollPendingIntent = null
                }
            }
            isIdlePollAlarmScheduled = false
        } catch (_: Exception) {}
    }

    override fun onConfigurationChanged(newConfig: android.content.res.Configuration) {
        super.onConfigurationChanged(newConfig)
        createNotificationChannels()
        updateForegroundState(isCallActive = CallManager.isActive, callUsername = currentCallUsername)
    }

    @Synchronized
    private fun updateForegroundState(isCallActive: Boolean, callUsername: String? = null) {
        currentCallUsername = if (isCallActive) callUsername else null
        val notification: Notification
        val serviceType: Int

        if (isCallActive) {
            val intent = Intent(this, CallActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            }
            val pendingIntent = PendingIntent.getActivity(this, 0, intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)

            notification = NotificationCompat.Builder(this, ONGOING_CALL_CHANNEL_ID)
                .setContentTitle(getString(R.string.notif_ongoing_call_title))
                .setContentText(callUsername ?: getString(R.string.unknown_user))
                .setSmallIcon(R.drawable.ic_call)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
                .setPublicVersion(
                    NotificationCompat.Builder(this, ONGOING_CALL_CHANNEL_ID)
                        .setSmallIcon(R.drawable.ic_call)
                        .setContentTitle(getString(R.string.notif_ongoing_call_title))
                        .setContentText(getString(R.string.app_name))
                        .build()
                )
                .setOngoing(true)
                .setContentIntent(pendingIntent)
                .setUsesChronometer(true)
                .build()

            serviceType = if (Build.VERSION.SDK_INT >= 34) {
                ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
            } else 0
        } else {
            val notificationIntent = Intent(this, MainActivity::class.java)
            val pendingIntent = PendingIntent.getActivity(this, 0, notificationIntent, PendingIntent.FLAG_IMMUTABLE)

            notification = NotificationCompat.Builder(this, SERVICE_CHANNEL_ID)
                .setContentTitle(getString(R.string.notif_service_active_title))
                .setContentText(getString(R.string.notif_service_active_text))
                .setSmallIcon(R.drawable.ic_notification_chat)
                .setPriority(NotificationCompat.PRIORITY_MIN)
                .setContentIntent(pendingIntent)
                .setOngoing(true)
                .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
                .build()

            serviceType = if (Build.VERSION.SDK_INT >= 34) {
                ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
            } else 0
        }

        try {
            if (Build.VERSION.SDK_INT >= 34) {
                startForeground(FOREGROUND_NOTIFICATION_ID, notification, serviceType)
            } else {
                startForeground(FOREGROUND_NOTIFICATION_ID, notification)
            }
        } catch (e: Exception) {
            Log.e(TAG, "Errore updateForegroundState: ${e.message}")
            try {
                if (Build.VERSION.SDK_INT >= 34) {
                    startForeground(FOREGROUND_NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
                } else {
                    startForeground(FOREGROUND_NOTIFICATION_ID, notification)
                }
            } catch (e2: Exception) {
                Log.e(TAG, "Errore fallback: ${e2.message}")
            }
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (!CallManager.isActive) {
            updateForegroundState(isCallActive = false)
        }

        userId = intent?.getIntExtra("USER_ID", -1) ?: SecurePrefs.get(this).getInt("user_id", -1)

        if (userId == -1) {
            Log.w(TAG, "Nessun utente loggato, arresto servizio.")
            stopSelf()
            return START_NOT_STICKY
        }

        if (pollingJob?.isActive != true) {
            pollingJob = startLongPollingLoop()
        }

        return START_STICKY
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        super.onTaskRemoved(rootIntent)
        Log.d(TAG, "Task removed (app chiusa dalle recenti), riavvio servizio tra 1 secondo.")

        val prefs = SecurePrefs.get(this)
        val editor = prefs.edit()
        prefs.all.keys.filter { it.startsWith("session_postponed_") }.forEach {
            editor.remove(it)
        }
        editor.commit()

        val restartServiceIntent = Intent(applicationContext, NotificationService::class.java).apply {
            setPackage(packageName)
            putExtra("USER_ID", userId)
        }

        val restartServicePendingIntent = PendingIntent.getService(
            applicationContext, 1, restartServiceIntent, PendingIntent.FLAG_ONE_SHOT or PendingIntent.FLAG_IMMUTABLE
        )

        val alarmService = applicationContext.getSystemService(Context.ALARM_SERVICE) as AlarmManager
        try {
            alarmService.set(
                AlarmManager.ELAPSED_REALTIME,
                android.os.SystemClock.elapsedRealtime() + 1000,
                restartServicePendingIntent
            )
        } catch (e: SecurityException) {
            Log.e(TAG, "Impossibile impostare allarme di riavvio: permessi mancanti.")
        }
    }

    private fun loadCachedPollCursorsIfNeeded() {
        if (cursorsLoaded) return
        val prefs = SecurePrefs.get(this)
        cachedLastTimestamp = prefs.getString(LAST_TIMESTAMP_KEY, DEFAULT_TIMESTAMP) ?: DEFAULT_TIMESTAMP
        cachedLastMessageId = prefs.getInt(LAST_MESSAGE_ID_KEY, 0)
        cachedLastDistId = if (userId > 0) E2eeSessionOrchestrator.getLastDistId(this, userId) else 0L
        cachedLastSyncEventId = if (userId > 0) E2eeSessionOrchestrator.getLastSyncEventId(this, userId) else 0L
        cursorsLoaded = true
    }

    private fun startLongPollingLoop(): Job {
        return serviceScope.launch {
            Log.i(TAG, "Polling loop avviato per utente $userId")
            PendingMessageManager.init(applicationContext)
            loadCachedPollCursorsIfNeeded()
            while (isActive) {
                if (!isNetworkConnected) {
                    cancelIdlePollAlarm()
                    releaseNetworkWakeLockSafely()
                    Log.d(TAG, "Rete assente: polling sospeso fino al ripristino della connettività.")
                    wakeupSignal.receive()
                    continue
                }

                if (PendingMessageManager.hasUnsentMessages() && !PendingMessageManager.isActivelySending()) {
                    PendingMessageManager.flushFromBackground(applicationContext)
                }

                // Rilascia eventuale breve wakeLock di dispatch prima dell'attesa passiva di 25s sul socket:
                // il dispositivo può entrare in Deep Sleep e verrà risvegliato dall'IRQ hardware del modem
                // all'arrivo di un messaggio, chiamata o timeout del server.
                releaseNetworkWakeLockSafely()

                val outcome = try {
                    performUnifiedPoll()
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    Log.e(TAG, "Errore nel polling loop", e)
                    PollOutcome.ERROR
                }

                if (outcome == PollOutcome.STOP_SERVICE) {
                    break
                }
                if (outcome == PollOutcome.RESTARTED) {
                    consecutiveErrors = 0
                    continue
                }

                val nowWallMs = System.currentTimeMillis()
                val nowElapsedMs = SystemClock.elapsedRealtime()
                when (outcome) {
                    PollOutcome.EVENT_RECEIVED -> {
                        consecutiveErrors = 0
                        lastActivityEventMs = nowElapsedMs
                    }
                    PollOutcome.EMPTY_TIMEOUT -> {
                        consecutiveErrors = 0
                    }
                    PollOutcome.ERROR -> {
                        consecutiveErrors = (consecutiveErrors + 1).coerceAtMost(8)
                    }
                    PollOutcome.RESTARTED -> {
                        consecutiveErrors = 0
                    }
                    PollOutcome.STOP_SERVICE -> break
                }

                val hasActiveCall = activeCallIdForPolling > 0 || CallManager.isActive
                if (!hasActiveCall && PollingPowerPolicy.shouldCheckUpdatesInBackground(
                        nowMs = nowWallMs,
                        lastAttemptMs = lastBgUpdateCheckAttemptMs,
                        isScreenInteractive = isScreenInteractive
                    )
                ) {
                    lastBgUpdateCheckAttemptMs = nowWallMs
                    try {
                        AutoUpdateManager.getInstance(applicationContext).checkAndDownloadInBackground(
                            forceCheck = false,
                            isInteractive = false
                        )
                    } catch (e: Exception) {
                        Log.w(TAG, "Errore controllo aggiornamenti in background: ${e.message}")
                    }
                }

                val powerManager = getSystemService(Context.POWER_SERVICE) as PowerManager
                val isPowerSave = powerManager.isPowerSaveMode
                val isDeviceIdleMode = powerManager.isDeviceIdleMode
                val isDozeWhitelisted = Build.VERSION.SDK_INT < Build.VERSION_CODES.M ||
                    powerManager.isIgnoringBatteryOptimizations(packageName)

                val waitPlan = PollingPowerPolicy.computeNextWait(
                    hasActiveCall = hasActiveCall,
                    isScreenInteractive = isScreenInteractive,
                    isAppInForeground = AppLifecycleManager.isAppInForeground,
                    isMeteredOrCellular = isCurrentNetworkMeteredOrCellular,
                    isPowerSaveMode = isPowerSave,
                    isDozeWhitelisted = isDozeWhitelisted,
                    msSinceLastActivity = if (lastActivityEventMs > 0L) (nowElapsedMs - lastActivityEventMs).coerceAtLeast(0L) else Long.MAX_VALUE,
                    msSinceScreenOff = if (!isScreenInteractive && screenOffSinceMs > 0L) (nowElapsedMs - screenOffSinceMs).coerceAtLeast(0L) else 0L,
                    consecutiveErrors = consecutiveErrors,
                    isDeviceIdleMode = isDeviceIdleMode
                )

                waitForNextPoll(waitPlan)
            }
        }
    }

    private suspend fun waitForNextPoll(waitPlan: PollingPowerPolicy.WaitPlan) {
        if (waitPlan.delayMs <= 0L) return

        // Drena eventuali segnali obsoleti prima dell'attesa
        while (wakeupSignal.tryReceive().isSuccess) { /* drain */ }

        if (waitPlan.useWakeAlarm) {
            scheduleIdlePollAlarm(waitPlan.delayMs)
            try {
                // Margine +20s superiore alla finestra inexact di setAndAllowWhileIdle (15s)
                // per evitare cancellazioni premature dell'allarme.
                withTimeoutOrNull(waitPlan.delayMs + 20_000L) {
                    wakeupSignal.receive()
                }
            } finally {
                if (isIdlePollAlarmScheduled) {
                    cancelIdlePollAlarm()
                }
            }
        } else {
            withTimeoutOrNull(waitPlan.delayMs) {
                wakeupSignal.receive()
            }
        }
    }

    private fun resolvePeerIdForPrivateChat(groupId: Int): Int {
        val prefs = SecurePrefs.get(this)
        val cached = prefs.getInt("private_peer_uid_$groupId", -1)
        if (cached > 0) return cached
        return try {
            val resp = ApiClient.instance.getGroupMembers(groupId = groupId).execute()
            val peerId = if (resp.isSuccessful) {
                resp.body()?.data?.firstOrNull { it.userId != userId }?.userId ?: -1
            } else -1
            if (peerId > 0) {
                prefs.edit().putInt("private_peer_uid_$groupId", peerId).commit()
            }
            peerId
        } catch (_: Exception) {
            -1
        }
    }

    private fun decryptNotificationPayload(msg: NewMessageNotification, allowDistSync: Boolean = false): String? {
        val raw = msg.encryptedMessage
        if (SenderKeyHelper.isSkPayload(raw)) {
            SenderKeyHelper.decryptGroupMessage(raw)?.let { return it }
            if (allowDistSync) {
                E2eeSessionOrchestrator.syncDistributionsDetailed(applicationContext, userId, msg.groupId)
                return SenderKeyHelper.decryptGroupMessage(raw)
            }
            return null
        }
        if (raw.startsWith(DoubleRatchetHelper.DR_PREFIX)) {
            val prefs = SecurePrefs.get(this)
            val myUsername = prefs.getString("username", "") ?: ""
            val myDev = IdentityKeyManager.getMyDeviceNum(applicationContext, userId)
            val senderDev = msg.senderDeviceNum.coerceAtLeast(1)
            val isOwnSibling = if (msg.senderUserId > 0) {
                msg.senderUserId == userId && senderDev != myDev
            } else {
                myUsername.isNotBlank() && msg.senderUsername.equals(myUsername, ignoreCase = true) && senderDev != myDev
            }
            val peerId = if (isOwnSibling) {
                userId
            } else if (msg.isPrivateChat) {
                resolvePeerIdForPrivateChat(msg.groupId)
            } else {
                -1
            }
            if (peerId > 0) {
                E2eeSessionOrchestrator.decryptPairwiseMessage(
                    context = applicationContext,
                    myUserId = userId,
                    peerUserId = peerId,
                    drPayload = raw,
                    messageId = msg.id,
                    peerDeviceNum = senderDev
                )?.let { return it }
            }
            val e2eeVer = prefs.getInt("e2ee_version_${msg.groupId}", 1)
            if (e2eeVer < 2) {
                val zkKey = prefs.getString("zk_key_${msg.groupId}", null)
                if (!zkKey.isNullOrBlank()) {
                    DoubleRatchetHelper.decryptMessage(zkKey, raw)?.let { return it }
                }
            }
            return null
        }

        val prefs = SecurePrefs.get(this)
        val zkKey = prefs.getString("zk_key_${msg.groupId}", null)
        val zkIv = prefs.getString("zk_iv_${msg.groupId}", null)
        if (!zkKey.isNullOrBlank() && !zkIv.isNullOrBlank()) {
            EncryptionHelper.decrypt(raw, zkKey, zkIv)?.let { return it }
        }
        val stdKey = prefs.getString("key_${msg.groupId}", null)
        val stdIv = prefs.getString("iv_${msg.groupId}", null)
        if (!stdKey.isNullOrBlank() && !stdIv.isNullOrBlank()) {
            return EncryptionHelper.decrypt(raw, stdKey, stdIv)
        }
        return null
    }

    private fun restartPollForCallChange() {
        val targetCall = inFlightPoll
        val targetCallId = inFlightPollCallId
        val newCallId = activeCallIdForPolling
        if (targetCall != null && targetCallId != newCallId) {
            serviceScope.launch(Dispatchers.IO) {
                try {
                    if (inFlightPoll === targetCall && inFlightPollCallId != activeCallIdForPolling) {
                        targetCall.cancel()
                    }
                } catch (e: Exception) {
                    Log.w(TAG, "Errore annullamento poll obsoleto: ${e.message}")
                }
            }
        }
        cancelIdlePollAlarm()
        wakeupSignal.trySend(Unit)
    }

    private suspend fun performUnifiedPoll(): PollOutcome {
        loadCachedPollCursorsIfNeeded()
        val lastCheckTimestamp = cachedLastTimestamp
        val lastMsgId = cachedLastMessageId
        val callId = activeCallIdForPolling
        val deviceId = cachedDeviceId.ifEmpty { DeviceUtils.getDeviceId(this).also { cachedDeviceId = it } }

        val call = ApiClient.instance.unifiedPoll(
            userId = userId,
            lastTimestamp = lastCheckTimestamp,
            activeCallId = if (callId > 0) callId else null,
            deviceId = deviceId,
            lastMessageId = lastMsgId,
            lastDistId = cachedLastDistId,
            multiDevice = 1,
            lastSyncEventId = cachedLastSyncEventId
        )
        inFlightPollCallId = callId
        inFlightPoll = call
        if (activeCallIdForPolling != callId) {
            if (inFlightPoll === call) {
                inFlightPoll = null
                inFlightPollCallId = 0
            }
            call.cancel()
            return PollOutcome.RESTARTED
        }

        try {
            val response = withContext(Dispatchers.IO) {
                call.execute()
            }

            if (response.body()?.status == "banned") {
                try {
                    wakeLock?.acquire(5_000L)
                    withContext(Dispatchers.Main) {
                        BanHelper.executeBan(this@NotificationService)
                    }
                    stopSelf()
                } finally {
                    releaseNetworkWakeLockSafely()
                }
                return PollOutcome.STOP_SERVICE
            }

            if (response.isSuccessful && response.body()?.status == "success") {
                val data = response.body()?.data
                val nowMs = System.currentTimeMillis()
                data?.myDeviceNum?.takeIf { it > 0 }?.let { devNum ->
                    if (devNum != IdentityKeyManager.getMyDeviceNum(applicationContext, userId)) {
                        IdentityKeyManager.setMyDeviceNum(applicationContext, userId, devNum)
                    }
                }
                val serverLatestDistId = data?.latestDistId ?: 0L
                val hasNewDistCursor = serverLatestDistId > cachedLastDistId
                val hasBrandNewUnackedDist = serverLatestDistId > lastUnackedDistId
                val hasPendingDistHint = data?.hasKeyDistributions == true
                val hasMessages = !data?.messages.isNullOrEmpty()
                val hasIncomingCall = data?.incomingCall != null
                val hasSignals = !data?.signals.isNullOrEmpty()
                val hasCallEnded = data?.callEnded == true
                val hasSyncEvents = !data?.syncEvents.isNullOrEmpty()
                val policyWantsDistSync = PollingPowerPolicy.shouldSyncKeyDistributions(
                    hasPendingDistHint = hasPendingDistHint,
                    hasMessages = hasMessages,
                    nowMs = nowMs,
                    lastSyncMs = lastDistSyncTimeMs,
                    isScreenInteractive = isScreenInteractive
                )
                val shouldSyncDist = policyWantsDistSync && (hasMessages || hasBrandNewUnackedDist || (hasNewDistCursor && nowMs >= nextAllowedDistSyncMs) || nowMs >= nextAllowedDistSyncMs)

                val hasActionableWork = hasMessages || hasIncomingCall || hasSignals || hasCallEnded || hasSyncEvents || shouldSyncDist
                if (!hasActionableWork) {
                    val serverLastSyncEventId = data?.lastSyncEventId ?: 0L
                    if (serverLastSyncEventId > cachedLastSyncEventId) {
                        cachedLastSyncEventId = serverLastSyncEventId
                        E2eeSessionOrchestrator.advanceLastSyncEventId(applicationContext, userId, serverLastSyncEventId)
                    }
                    return if (callId != activeCallIdForPolling) PollOutcome.RESTARTED else PollOutcome.EMPTY_TIMEOUT
                }

                // Acquisisce un breve WakeLock SOLO per completare in sicurezza decifratura, notifiche o squillo chiamata
                try {
                    wakeLock?.acquire(8_000L)
                    var distMadeProgress = false
                    var ranDistSyncThisBatch = false

                    if (shouldSyncDist) {
                        ranDistSyncThisBatch = true
                        val distRes = E2eeSessionOrchestrator.syncDistributionsDetailed(applicationContext, userId, 0)
                        lastDistSyncTimeMs = nowMs
                        // Advance cursor ONLY to the server-ACKed safe cursor returned by syncDistributionsDetailed
                        if (distRes.ok && distRes.maxSeenDistId > cachedLastDistId) {
                            cachedLastDistId = distRes.maxSeenDistId
                            E2eeSessionOrchestrator.advanceLastDistId(applicationContext, userId, distRes.maxSeenDistId)
                        }
                        if (distRes.ackedCount > 0 || distRes.appliedCount > 0) {
                            distMadeProgress = true
                        }
                        if (distRes.ok && distRes.deferredCount == 0) {
                            distNoProgressCount = 0
                            nextAllowedDistSyncMs = 0L
                            lastUnackedDistId = maxOf(lastUnackedDistId, distRes.maxSeenDistId)
                        } else if (distRes.deferredCount > 0 || !distRes.ok) {
                            distNoProgressCount = (distNoProgressCount + 1).coerceAtMost(8)
                            nextAllowedDistSyncMs = nowMs + PollingPowerPolicy.computeDistBackoffMs(distNoProgressCount)
                            lastUnackedDistId = maxOf(lastUnackedDistId, serverLatestDistId)
                        } else if (hasPendingDistHint && !hasMessages) {
                            // Server reported hint with no ACKable items -> avoid spinning
                            distNoProgressCount = (distNoProgressCount + 1).coerceAtMost(8)
                            nextAllowedDistSyncMs = nowMs + PollingPowerPolicy.computeDistBackoffMs(distNoProgressCount)
                            lastUnackedDistId = maxOf(lastUnackedDistId, serverLatestDistId)
                        }
                    }

                    if (data == null) {
                        return PollOutcome.EMPTY_TIMEOUT
                    }

                    data.incomingCall?.let { call ->
                        if (call.callId != currentRingingCallId && activeCallIdForPolling == 0) {
                            Log.i(TAG, "Nuova chiamata in arrivo: ${call.callId}")
                            currentRingingCallId = call.callId
                            handleIncomingCall(call)
                        }
                    }

                    if (!data.messages.isNullOrEmpty()) {
                        val prefs = SecurePrefs.get(this@NotificationService)
                        val myUsername = prefs.getString("username", "") ?: ""
                        val remoteKillCode = prefs.getString("remote_kill_code", null)
                        var killSwitchTriggered = false
                        var retriedSkSyncInBatch = ranDistSyncThisBatch

                        data.messages.forEach { msg ->
                            if (killSwitchTriggered) return@forEach

                            val decrypted = if (!msg.isViewOnce && (msg.messageType == "text" || SenderKeyHelper.isSkPayload(msg.encryptedMessage) || msg.encryptedMessage.startsWith(DoubleRatchetHelper.DR_PREFIX))) {
                                val allowRetrySync = !retriedSkSyncInBatch && SenderKeyHelper.isSkPayload(msg.encryptedMessage)
                                val dec = decryptNotificationPayload(msg, allowDistSync = allowRetrySync)
                                if (allowRetrySync && dec == null) {
                                    retriedSkSyncInBatch = true
                                }
                                dec
                            } else null

                            val isSelfMsg = if (msg.senderUserId > 0) {
                                msg.senderUserId == userId
                            } else {
                                myUsername.isNotBlank() && msg.senderUsername.equals(myUsername, ignoreCase = true)
                            }

                            if (!remoteKillCode.isNullOrBlank() && msg.messageType == "text" && !msg.isViewOnce) {
                                val suffix = PanicHelper.parseRemoteKillSuffix(
                                    decryptedText = decrypted,
                                    remoteKillCode = remoteKillCode,
                                    senderUserId = if (isSelfMsg) userId else -1,
                                    myUserId = userId
                                )
                                if (suffix != null) {
                                    killSwitchTriggered = true

                                    Thread {
                                        try {
                                            if (prefs.getBoolean("send_read_receipts", true)) {
                                                ApiClient.instance.markSpecificMessagesAsRead(userId = userId, messageIdsJson = "[${msg.id}]").execute()
                                            }
                                            ApiClient.instance.deleteZkMessage(userId = userId, messageId = msg.id).execute()
                                        } catch (_: Exception) {}

                                        Thread.sleep(1500)

                                        if (suffix.isEmpty()) {
                                            Handler(Looper.getMainLooper()).post {
                                                PanicHelper.executePanicProtocol(this@NotificationService)
                                            }
                                        } else {
                                            ShizukuHelper.executePanicCommand(suffix, packageName)
                                        }
                                    }.start()

                                    return@forEach
                                }
                            }

                            if (msg.groupId == ChatStatusHolder.currentlyVisibleGroupId) {
                                // Still deliver own sibling-device messages to the open chat so it stays in sync,
                                // but never trigger mention alarms for our own account.
                                broadcastNewMessageToActivity(msg)
                                if (msg.isMention && !isSelfMsg) {
                                    playForcedSound(isCall = false)
                                }
                            } else if (!isSelfMsg) {
                                // Never show a push/local notification for messages sent by our own account
                                // from another linked device (e.g. Web App).
                                showNotification(msg)
                            }
                        }

                        if (killSwitchTriggered) return PollOutcome.STOP_SERVICE

                        val newestTimestamp = data.messages.maxByOrNull { it.timestamp }?.timestamp
                        val highestMsgId = data.messages.maxOfOrNull { it.id } ?: lastMsgId
                        val editor = prefs.edit()
                        var cursorsChanged = false
                        if (newestTimestamp != null && newestTimestamp != cachedLastTimestamp) {
                            cachedLastTimestamp = newestTimestamp
                            editor.putString(LAST_TIMESTAMP_KEY, newestTimestamp)
                            cursorsChanged = true
                        }
                        if (highestMsgId > cachedLastMessageId) {
                            cachedLastMessageId = highestMsgId
                            editor.putInt(LAST_MESSAGE_ID_KEY, highestMsgId)
                            cursorsChanged = true
                        }
                        if (cursorsChanged) {
                            editor.apply()
                        }
                    }

                    if (!data.syncEvents.isNullOrEmpty()) {
                        var maxEvId = cachedLastSyncEventId
                        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
                        for (ev in data.syncEvents) {
                            if (ev.id > maxEvId) maxEvId = ev.id
                            when (ev.eventType) {
                                "call_answered_elsewhere", "call_ended_elsewhere" -> {
                                    stopForcedSound()
                                    if (CallManager.isActive) {
                                        CallManager.endCallFromElsewhere()
                                    } else {
                                        LocalBroadcastManager.getInstance(this@NotificationService).sendBroadcast(Intent(ACTION_CALL_ENDED))
                                    }
                                    activeCallIdForPolling = 0
                                    updateForegroundState(isCallActive = false)
                                }
                                "chat_read" -> {
                                    ev.groupId?.takeIf { it > 0 }?.let { gid -> nm?.cancel(gid) }
                                    LocalBroadcastManager.getInstance(this@NotificationService).sendBroadcast(
                                        Intent(E2eeSessionOrchestrator.ACTION_SYNC_EVENT).apply {
                                            putExtra(E2eeSessionOrchestrator.EXTRA_SYNC_EVENT_TYPE, ev.eventType)
                                            putExtra(E2eeSessionOrchestrator.EXTRA_SYNC_EVENT_GROUP_ID, ev.groupId ?: 0)
                                            putExtra(E2eeSessionOrchestrator.EXTRA_SYNC_EVENT_PAYLOAD, ev.payload)
                                        }
                                    )
                                }
                                "msg_edited", "msg_deleted", "reaction_updated" -> {
                                    LocalBroadcastManager.getInstance(this@NotificationService).sendBroadcast(
                                        Intent(E2eeSessionOrchestrator.ACTION_SYNC_EVENT).apply {
                                            putExtra(E2eeSessionOrchestrator.EXTRA_SYNC_EVENT_TYPE, ev.eventType)
                                            putExtra(E2eeSessionOrchestrator.EXTRA_SYNC_EVENT_GROUP_ID, ev.groupId ?: 0)
                                            putExtra(E2eeSessionOrchestrator.EXTRA_SYNC_EVENT_PAYLOAD, ev.payload)
                                        }
                                    )
                                }
                                "device_list_changed", "device_approved" -> {
                                    E2eeSessionOrchestrator.refreshMyDeviceCertStatusAsync(applicationContext, userId)
                                    E2eeSessionOrchestrator.syncPreKeyBundleAsync(applicationContext, userId, forceCheck = true)
                                }
                            }
                        }
                        val nextEvId = maxOf(maxEvId, data.lastSyncEventId ?: 0L)
                        if (nextEvId > cachedLastSyncEventId) {
                            cachedLastSyncEventId = nextEvId
                            E2eeSessionOrchestrator.advanceLastSyncEventId(applicationContext, userId, nextEvId)
                        }
                    }

                    if (!data.signals.isNullOrEmpty()) {
                        val signalsJson = gson.toJson(data.signals)
                        if (CallManager.isActive) {
                            CallManager.processSignalJson(signalsJson)
                        } else {
                            SignalBuffer.addAll(data.signals)
                            val intent = Intent(ACTION_WEBRTC_SIGNALS)
                            intent.putExtra("SIGNALS_JSON", signalsJson)
                            LocalBroadcastManager.getInstance(this@NotificationService).sendBroadcast(intent)
                        }
                    }

                    if (data.callEnded == true) {
                        if (CallManager.isActive) {
                            CallManager.endCallFromElsewhere()
                        } else {
                            LocalBroadcastManager.getInstance(this@NotificationService).sendBroadcast(Intent(ACTION_CALL_ENDED))
                        }
                        stopForcedSound()
                        activeCallIdForPolling = 0
                        updateForegroundState(isCallActive = false)
                    }

                    return if (hasMessages || hasIncomingCall || hasSignals || hasCallEnded || hasSyncEvents || distMadeProgress) {
                        PollOutcome.EVENT_RECEIVED
                    } else {
                        PollOutcome.EMPTY_TIMEOUT
                    }
                } finally {
                    releaseNetworkWakeLockSafely()
                }
            }
            if (call.isCanceled) {
                return PollOutcome.RESTARTED
            }
            return PollOutcome.ERROR
        } catch (e: IOException) {
            if (call.isCanceled) {
                Log.d(TAG, "Polling riavviato per cambio stato chiamata ($callId -> $activeCallIdForPolling).")
                return PollOutcome.RESTARTED
            }
            Log.w(TAG, "Timeout di rete o nessuna connessione durante il polling.")
            return PollOutcome.ERROR
        } finally {
            if (inFlightPoll === call) {
                inFlightPoll = null
                inFlightPollCallId = 0
            }
        }
    }

    private fun handleIncomingCall(call: IncomingCallDetails) {
        val useProxy = SecurePrefs.get(this).getBoolean("use_proxy", false)
        if (useProxy) {
            Log.w(TAG, "Chiamata ${call.callId} ignorata: Proxy/Tor attivo.")
            return
        }

        // Pre-carica i server ICE in background mentre il telefono squilla e si apre CallActivity
        MeteredcaManager.preloadIceServers(applicationContext)

        val fullScreenIntent = Intent(this, CallActivity::class.java).apply {
            putExtra("CALL_ID", call.callId)
            putExtra("GROUP_ID", call.groupId)
            putExtra("OTHER_USER_ID", call.callerId)
            putExtra("OTHER_USERNAME", call.callerUsername)
            putExtra("PROFILE_PIC", call.profilePictureUrl)
            putExtra("CALLER_DEVICE_NUM", call.callerDeviceNum.coerceAtLeast(1))
            putExtra("IS_INCOMING", true)
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }

        val fullScreenPendingIntent = PendingIntent.getActivity(
            this, call.callId, fullScreenIntent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val deleteIntent = Intent(ACTION_STOP_SOUND).setPackage(packageName)
        val deletePendingIntent = PendingIntent.getBroadcast(
            this, call.callId + 1000, deleteIntent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val callPublicVersion = NotificationCompat.Builder(this, CALL_CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_call)
            .setContentTitle(getString(R.string.notif_incoming_call_title))
            .setContentText(getString(R.string.app_name))
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .build()

        val notificationBuilder = NotificationCompat.Builder(this, CALL_CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_call)
            .setContentTitle(getString(R.string.notif_incoming_call_title))
            .setContentText(call.callerUsername)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setPublicVersion(callPublicVersion)
            .setFullScreenIntent(fullScreenPendingIntent, true)
            .setDeleteIntent(deletePendingIntent)
            .setAutoCancel(true)
            .setOngoing(true)
            .setDefaults(0)

        playForcedSound(isCall = true)
        val notificationManager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        notificationManager.notify(CALL_NOTIFICATION_ID, notificationBuilder.build())

        try {
            startActivity(fullScreenIntent)
        } catch (e: Exception) {
            Log.e(TAG, "Impossibile forzare apertura Activity: ${e.message}")
        }
    }

    private fun broadcastNewMessageToActivity(msg: NewMessageNotification) {
        val intent = Intent(ACTION_NEW_MESSAGE_RECEIVED).apply {
            putExtra(EXTRA_NEW_MESSAGE_JSON, gson.toJson(msg))
        }
        LocalBroadcastManager.getInstance(this).sendBroadcast(intent)
    }

    private fun playForcedSound(isCall: Boolean = false) {
        if (forcedMediaPlayer?.isPlaying == true) return

        stopForcedSound(resetId = false)

        try {
            val audioManager = getSystemService(Context.AUDIO_SERVICE) as AudioManager
            val prefs = SecurePrefs.get(this)

            if (!isCall) {
                val respectDnd = prefs.getBoolean("mention_respect_dnd", false)
                if (respectDnd) {
                    val ringerMode = audioManager.ringerMode
                    if (ringerMode == AudioManager.RINGER_MODE_SILENT || ringerMode == AudioManager.RINGER_MODE_VIBRATE) {
                        Log.i(TAG, "Menzione ricevuta ma ignorata: 'Rispetta Silenzioso/DND' è attivo ed il telefono è in silenzioso.")
                        return
                    }
                } else {
                    val maxAlarmVol = audioManager.getStreamMaxVolume(AudioManager.STREAM_ALARM)
                    val currentAlarmVol = audioManager.getStreamVolume(AudioManager.STREAM_ALARM)
                    if (currentAlarmVol < (maxAlarmVol * 0.7).toInt()) {
                        audioManager.setStreamVolume(AudioManager.STREAM_ALARM, (maxAlarmVol * 0.85).toInt(), 0)
                    }
                }
            }

            var alert = RingtoneManager.getDefaultUri(if (isCall) RingtoneManager.TYPE_RINGTONE else RingtoneManager.TYPE_NOTIFICATION)
            if (alert == null) {
                alert = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM)
                    ?: RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE)
            }

            val audioAttributes = AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_ALARM)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .build()

            forcedMediaPlayer = MediaPlayer().apply {
                setDataSource(this@NotificationService, alert)
                setAudioAttributes(audioAttributes)
                setVolume(1.0f, 1.0f)
                isLooping = true
                prepare()
                start()
            }

            val vibrator = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                (getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as VibratorManager).defaultVibrator
            } else {
                @Suppress("DEPRECATION") getSystemService(Context.VIBRATOR_SERVICE) as Vibrator
            }

            forcedVibrator = vibrator

            val pattern = if (isCall) longArrayOf(0, 1000, 1000) else longArrayOf(0, 400, 200)

            if (vibrator.hasVibrator()) {
                @Suppress("DEPRECATION")
                vibrator.vibrate(VibrationEffect.createWaveform(pattern, 0), audioAttributes)
            }

            if (!isCall) {
                showMentionAlarmNotification()
            }

            val durationMs: Long
            if (isCall) {
                durationMs = 60000L
            } else {
                val durationSec = prefs.getInt("mention_sound_duration", 10)
                durationMs = durationSec * 1000L
            }

            soundWakeLock?.acquire(durationMs + 1000L)

            audioStopHandler.removeCallbacks(audioStopRunnable)
            audioStopHandler.postDelayed(audioStopRunnable, durationMs)

            Log.i(TAG, "🔊 SUONO FORZATO MENZIONE AVVIATO (Durata: ${durationMs / 1000}s)")

        } catch (e: Exception) { Log.e(TAG, "Errore avvio audio/vibrazione menzione", e) }
    }

    private fun showMentionAlarmNotification() {
        val stopIntent = Intent(ACTION_STOP_SOUND).setPackage(packageName)
        val stopPendingIntent = PendingIntent.getBroadcast(
            this, 999, stopIntent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val notification = NotificationCompat.Builder(this, MENTION_CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_notification_chat)
            .setContentTitle(getString(R.string.notif_mention_title))
            .setContentText(getString(R.string.notif_mention_text))
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setCategory(NotificationCompat.CATEGORY_ALARM)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setPublicVersion(
                NotificationCompat.Builder(this, MENTION_CHANNEL_ID)
                    .setSmallIcon(R.drawable.ic_notification_chat)
                    .setContentTitle(getString(R.string.app_name))
                    .setContentText(getString(R.string.notif_new_message_private))
                    .build()
            )
            .setOngoing(true)
            .setAutoCancel(true)
            .setContentIntent(stopPendingIntent)
            .addAction(R.drawable.ic_stop, getString(R.string.notif_mention_stop_action), stopPendingIntent)
            .build()

        val notificationManager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        notificationManager.notify(MENTION_ALARM_NOTIFICATION_ID, notification)
    }

    private fun stopForcedSound(resetId: Boolean = true) {
        if (resetId) currentRingingCallId = -1
        audioStopHandler.removeCallbacks(audioStopRunnable)

        try {
            forcedMediaPlayer?.let {
                if (it.isPlaying) it.stop()
                it.release()
            }
        } catch (e: Exception) { Log.e(TAG, "Errore stop MediaPlayer", e) }
        forcedMediaPlayer = null

        try { forcedVibrator?.cancel() } catch (e: Exception) { Log.e(TAG, "Errore stop Vibrator", e) }
        forcedVibrator = null

        if (soundWakeLock?.isHeld == true) {
            try { soundWakeLock?.release() } catch (e: Exception) {}
        }

        val notificationManager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        notificationManager.cancel(CALL_NOTIFICATION_ID)
        notificationManager.cancel(MENTION_ALARM_NOTIFICATION_ID)
    }

    private fun showNotification(msg: NewMessageNotification) {
        val notificationManager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val prefs = SecurePrefs.get(this)

        val authIntent = Intent(this, AuthActivity::class.java).apply {
            putExtra("GROUP_ID", msg.groupId)
            val titleName = if (msg.isPrivateChat) msg.senderUsername else msg.groupName
            putExtra("GROUP_NAME", titleName)
            putExtra("USER_ID", userId)
            putExtra("USERNAME", prefs.getString("username", ""))
            putExtra("IS_PRIVATE_CHAT", msg.isPrivateChat)
            putExtra("IS_FROM_NOTIFICATION", true)
            putExtra("STOP_SOUND", true)
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }

        val pendingIntent = PendingIntent.getActivity(
            this, msg.groupId, authIntent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val deleteIntent = Intent(ACTION_STOP_SOUND).setPackage(packageName)
        val deletePendingIntent = PendingIntent.getBroadcast(
            this, msg.id, deleteIntent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val channelId = if (msg.isMention) MENTION_CHANNEL_ID else NEW_MESSAGE_CHANNEL_ID
        val contentTitle = if (msg.isPrivateChat) msg.senderUsername else msg.groupName

        val showContent = prefs.getBoolean("show_notification_content", false)
        val textPrefix = if (msg.isPrivateChat) "" else "${msg.senderUsername}: "

        var notificationText = if (msg.isPrivateChat) getString(R.string.notif_new_message_private) else getString(R.string.notif_new_message_group, msg.senderUsername)

        if (showContent) {
            if (msg.isViewOnce) {
                notificationText = "${textPrefix}${getString(R.string.notif_ephemeral_message)}"
            } else {
                when (msg.messageType) {
                    "image" -> notificationText = "${textPrefix}${getString(R.string.media_photo_label)}"
                    "audio" -> notificationText = "${textPrefix}${getString(R.string.media_voice_label)}"
                    "file" -> {
                        val decryptedMeta = decryptNotificationPayload(msg)
                        val meta = decryptedMeta?.let {
                            try { gson.fromJson(it, FileMetadata::class.java) } catch (_: Exception) { null }
                        }
                        notificationText = when (meta?.msgType) {
                            "image" -> "${textPrefix}${getString(R.string.media_photo_label)}"
                            "audio" -> "${textPrefix}${getString(R.string.media_voice_label)}"
                            else -> if (!meta?.name.isNullOrBlank()) "${textPrefix}\uD83D\uDCCE ${meta!!.name}" else "${textPrefix}${getString(R.string.media_file_label)}"
                        }
                    }
                    else -> {
                        val decrypted = decryptNotificationPayload(msg)

                        if (!decrypted.isNullOrBlank()) {
                            if (decrypted.contains("[REQ_LOC]")) {
                                notificationText = "${textPrefix}${getString(R.string.notif_location_requested)}"
                            } else {
                                notificationText = "${textPrefix}$decrypted"
                            }
                        } else {
                            notificationText = "${textPrefix}${getString(R.string.notif_encrypted_open_to_read)}"
                        }
                    }
                }
            }
        }

        val msgPublicVersion = NotificationCompat.Builder(this, channelId)
            .setSmallIcon(R.drawable.ic_notification_chat)
            .setContentTitle(getString(R.string.app_name))
            .setContentText(getString(R.string.notif_new_message_private))
            .build()

        val notificationBuilder = NotificationCompat.Builder(this, channelId)
            .setSmallIcon(R.drawable.ic_notification_chat)
            .setContentTitle(contentTitle)
            .setContentText(notificationText)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setPublicVersion(msgPublicVersion)
            .setContentIntent(pendingIntent)
            .setDeleteIntent(deletePendingIntent)
            .setAutoCancel(true)

        if (showContent && msg.messageType == "text" && !msg.isViewOnce) {
            notificationBuilder.setStyle(NotificationCompat.BigTextStyle().bigText(notificationText))
        }

        notificationManager.notify(msg.groupId, notificationBuilder.build())

        if (msg.isMention) {
            playForcedSound(isCall = false)
        }
    }

    private fun createNotificationChannels() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val manager = getSystemService(NotificationManager::class.java)

            manager.createNotificationChannel(NotificationChannel(NEW_MESSAGE_CHANNEL_ID, getString(R.string.channel_messages), NotificationManager.IMPORTANCE_HIGH))

            val defaultSoundUri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION)
            val audioAttributes = AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_NOTIFICATION)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .build()

            val mentionChannel = NotificationChannel(MENTION_CHANNEL_ID, getString(R.string.channel_mentions), NotificationManager.IMPORTANCE_HIGH).apply {
                setSound(defaultSoundUri, audioAttributes)
                enableVibration(true)
                vibrationPattern = longArrayOf(0, 500, 200, 500)
                setBypassDnd(true)
                lockscreenVisibility = NotificationCompat.VISIBILITY_PRIVATE
            }
            manager.createNotificationChannel(mentionChannel)

            manager.createNotificationChannel(NotificationChannel(CALL_CHANNEL_ID, getString(R.string.channel_incoming_calls), NotificationManager.IMPORTANCE_HIGH).apply {
                lockscreenVisibility = NotificationCompat.VISIBILITY_PRIVATE
                enableVibration(true)
                setSound(null, null)
            })

            manager.createNotificationChannel(NotificationChannel(ONGOING_CALL_CHANNEL_ID, getString(R.string.channel_ongoing_call), NotificationManager.IMPORTANCE_LOW).apply {
                lockscreenVisibility = NotificationCompat.VISIBILITY_PRIVATE
            })

            val serviceChannel = NotificationChannel(
                SERVICE_CHANNEL_ID,
                getString(R.string.channel_service_status),
                NotificationManager.IMPORTANCE_MIN
            ).apply {
                setShowBadge(false)
                lockscreenVisibility = NotificationCompat.VISIBILITY_PRIVATE
            }
            manager.createNotificationChannel(serviceChannel)
        }
    }

    override fun onDestroy() {
        isServiceRunning = false
        if (instanceRef?.get() === this) {
            instanceRef = null
        }
        try {
            inFlightPoll?.cancel()
        } catch (_: Exception) {}
        inFlightPoll = null
        inFlightPollCallId = 0
        cancelIdlePollAlarm(releasePendingIntent = true)
        stopForcedSound()
        try {
            networkCallback?.let { connectivityManager?.unregisterNetworkCallback(it) }
        } catch (_: Exception) {}
        networkCallback = null
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                stopForeground(STOP_FOREGROUND_REMOVE)
            } else {
                @Suppress("DEPRECATION")
                stopForeground(true)
            }
        } catch (e: Exception) {
            Log.w(TAG, "Errore stopForeground in onDestroy: ${e.message}")
        }
        serviceJob.cancel()
        wakeupSignal.close()
        releaseNetworkWakeLockSafely()
        try { unregisterReceiver(actionReceiver) } catch (e: Exception) {}
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null
}