package com.lollo1344.cryptionchat

import android.content.Context
import android.util.Log

object CrashReporter {

    private const val TAG = "CrashReporter"

    /**
     * Inizializzazione CrashReporter in modalita' locale/anti-forensics.
     * Nessun logcat estratto e nessun upload di rete verso log_uploader.php.
     */
    fun init(context: Context) {
        val defaultHandler = Thread.getDefaultUncaughtExceptionHandler()
        Thread.setDefaultUncaughtExceptionHandler { thread, throwable ->
            Log.e(TAG, "Uncaught exception (${throwable.javaClass.simpleName})")
            defaultHandler?.uncaughtException(thread, throwable)
        }
    }

    /**
     * Segnalazione errore non fatale solo su log locale di debug.
     */
    fun reportError(context: Context, throwable: Throwable) {
        if (!BuildConfig.DEBUG) return
        Log.w(TAG, "Local non-fatal error (${throwable.javaClass.simpleName})")
    }
}
