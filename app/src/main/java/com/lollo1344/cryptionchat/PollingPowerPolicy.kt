package com.lollo1344.cryptionchat

/**
 * Politica energetica pura e deterministica per il polling in background di [NotificationService].
 *
 * Obiettivi:
 * - Zero perdita di chiamate in entrata (finestra server `offering` = 45s -> pausa massima idle <= 20s).
 * - Latenza immediata durante chiamate attive, schermo acceso, finestra calda (<2 min) o Wi-Fi.
 * - Riduzione drastica dei pacchetti radio cellulari e dei cicli TLS in idle profondo a schermo spento.
 */
object PollingPowerPolicy {

    // In chiamata il server fa long-poll (sleep 50ms) e risponde appena arriva un segnale:
    // nessuna attesa lato client, solo un breve respiro in caso di errore.
    const val CALL_POLL_DELAY_MS = 0L
    const val CALL_POLL_ERROR_DELAY_MS = 1_000L
    const val FOREGROUND_POLL_DELAY_MS = 2_500L
    const val SCREEN_ON_BG_POLL_DELAY_MS = 4_000L
    const val SCREEN_OFF_REARM_DELAY_MS = 250L

    // Finestra calda dopo spegnimento schermo o ricezione messaggio/chiamata
    const val HOT_WINDOW_MS = 2 * 60 * 1000L

    // Pause in deep idle a schermo spento (sempre < 45s call window)
    const val DEEP_IDLE_CELLULAR_PAUSE_MS = 15_000L
    const val DEEP_IDLE_POWER_SAVE_PAUSE_MS = 20_000L
    const val DEEP_IDLE_WIFI_POWER_SAVE_PAUSE_MS = 10_000L

    // Backoff esponenziale su errori di rete (5s -> 10s -> 20s -> 40s -> 60s max)
    const val ERROR_BACKOFF_BASE_MS = 5_000L
    const val ERROR_BACKOFF_MAX_MS = 60_000L

    // Fallback periodico per E2eeSessionOrchestrator.syncDistributions()
    const val DIST_SYNC_INTERVAL_SCREEN_ON_MS = 5 * 60 * 1000L
    const val DIST_SYNC_INTERVAL_SCREEN_OFF_MS = 15 * 60 * 1000L

    // Throttle controlli aggiornamenti dal servizio background
    const val BG_UPDATE_CHECK_SCREEN_ON_MS = 60 * 60 * 1000L
    const val BG_UPDATE_CHECK_SCREEN_OFF_MS = 3 * 60 * 60 * 1000L

    data class WaitPlan(
        val delayMs: Long,
        val useWakeAlarm: Boolean
    )

    fun computeNextWait(
        hasActiveCall: Boolean,
        isScreenInteractive: Boolean,
        isAppInForeground: Boolean,
        isMeteredOrCellular: Boolean,
        isPowerSaveMode: Boolean,
        isDozeWhitelisted: Boolean,
        msSinceLastActivity: Long,
        msSinceScreenOff: Long,
        consecutiveErrors: Int,
        isDeviceIdleMode: Boolean = false
    ): WaitPlan {
        if (hasActiveCall) {
            val delay = if (consecutiveErrors > 0) CALL_POLL_ERROR_DELAY_MS else CALL_POLL_DELAY_MS
            return WaitPlan(delayMs = delay, useWakeAlarm = false)
        }

        if (consecutiveErrors > 0) {
            val shift = (consecutiveErrors - 1).coerceAtMost(4)
            val backoff = (ERROR_BACKOFF_BASE_MS shl shift).coerceAtMost(ERROR_BACKOFF_MAX_MS)
            return WaitPlan(
                delayMs = backoff,
                useWakeAlarm = !isScreenInteractive && isDozeWhitelisted && isDeviceIdleMode
            )
        }

        if (isScreenInteractive) {
            val delay = if (isAppInForeground) FOREGROUND_POLL_DELAY_MS else SCREEN_ON_BG_POLL_DELAY_MS
            return WaitPlan(delayMs = delay, useWakeAlarm = false)
        }

        // Schermo spento:
        // - Finestra calda (<2 min): riarmo rapido (250ms) senza allarme.
        // - Su Wi-Fi: MAI wakeup alarm hardware (il modem Wi-Fi dorme durante il long-poll passivo);
        //   con Risparmio Energetico attivo aggiunge una pausa leggera (10s) tramite solo timer coroutine.
        // - Su rete mobile in deep idle: pausa 15s (o 20s in Power Save), usando ELAPSED_REALTIME_WAKEUP
        //   SOLO se il dispositivo è effettivamente in Deep Doze (altrimenti zero wakeup alarm hardware).
        val isDeepIdle = msSinceScreenOff >= HOT_WINDOW_MS && msSinceLastActivity >= HOT_WINDOW_MS
        if (!isDeepIdle) {
            return WaitPlan(delayMs = SCREEN_OFF_REARM_DELAY_MS, useWakeAlarm = false)
        }

        if (isMeteredOrCellular) {
            if (!isDozeWhitelisted && isDeviceIdleMode) {
                return WaitPlan(delayMs = SCREEN_OFF_REARM_DELAY_MS, useWakeAlarm = false)
            }
            val pauseMs = if (isPowerSaveMode) DEEP_IDLE_POWER_SAVE_PAUSE_MS else DEEP_IDLE_CELLULAR_PAUSE_MS
            return WaitPlan(
                delayMs = pauseMs,
                useWakeAlarm = isDozeWhitelisted && isDeviceIdleMode
            )
        }

        if (isPowerSaveMode) {
            return WaitPlan(delayMs = DEEP_IDLE_WIFI_POWER_SAVE_PAUSE_MS, useWakeAlarm = false)
        }

        return WaitPlan(delayMs = SCREEN_OFF_REARM_DELAY_MS, useWakeAlarm = false)
    }

    // Backoff esponenziale per retry distribuzioni E2EE bloccate (15s -> 60s -> 5m -> 15m max)
    const val DIST_BACKOFF_INITIAL_MS = 15_000L
    const val DIST_BACKOFF_MAX_MS = 15 * 60 * 1000L

    fun computeDistBackoffMs(consecutiveNoProgress: Int): Long {
        return when {
            consecutiveNoProgress <= 0 -> 0L
            consecutiveNoProgress == 1 -> DIST_BACKOFF_INITIAL_MS
            consecutiveNoProgress == 2 -> 60_000L
            consecutiveNoProgress == 3 -> 5 * 60 * 1000L
            else -> DIST_BACKOFF_MAX_MS
        }
    }

    fun shouldSyncKeyDistributions(
        hasPendingDistHint: Boolean,
        hasMessages: Boolean,
        nowMs: Long,
        lastSyncMs: Long,
        isScreenInteractive: Boolean
    ): Boolean {
        if (hasPendingDistHint || hasMessages) return true
        if (lastSyncMs <= 0L) return true
        val intervalMs = if (isScreenInteractive) {
            DIST_SYNC_INTERVAL_SCREEN_ON_MS
        } else {
            DIST_SYNC_INTERVAL_SCREEN_OFF_MS
        }
        return (nowMs - lastSyncMs) >= intervalMs
    }

    fun shouldCheckUpdatesInBackground(
        nowMs: Long,
        lastAttemptMs: Long,
        isScreenInteractive: Boolean
    ): Boolean {
        if (lastAttemptMs <= 0L) return true
        val intervalMs = if (isScreenInteractive) {
            BG_UPDATE_CHECK_SCREEN_ON_MS
        } else {
            BG_UPDATE_CHECK_SCREEN_OFF_MS
        }
        return (nowMs - lastAttemptMs) >= intervalMs
    }
}
