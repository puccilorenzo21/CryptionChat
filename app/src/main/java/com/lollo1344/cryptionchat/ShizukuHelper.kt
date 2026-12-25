package com.lollo1344.cryptionchat

import android.content.pm.PackageManager
import android.util.Log
import rikka.shizuku.Shizuku
import java.io.BufferedReader
import java.io.InputStreamReader

object ShizukuHelper {

    private const val TAG = "ShizukuHelper"
    private val PACKAGE_NAME_REGEX = Regex("^[a-zA-Z0-9._]+$")

    fun isShizukuAvailable(): Boolean {
        if (try { Shizuku.pingBinder() } catch (_: Exception) { false }) return true

        for (i in 1..10) {
            try {
                Thread.sleep(200)
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
                return false
            }
            if (try { Shizuku.pingBinder() } catch (_: Exception) { false }) return true
        }
        return false
    }

    /**
     * Esegue esclusivamente azioni di panic fisse tramite argv espliciti (nessuna shell `sh -c`).
     */
    fun executePanicCommand(suffix: String, packageName: String) {
        if (!isShizukuAvailable()) {
            Log.e(TAG, "Shizuku non disponibile.")
            return
        }

        if (Shizuku.checkSelfPermission() != PackageManager.PERMISSION_GRANTED) {
            Log.e(TAG, "Permesso Shizuku non concesso.")
            return
        }

        when (suffix) {
            "/off" -> {
                executeFixedArgv(arrayOf("setprop", "sys.powerctl", "shutdown"))
                executeFixedArgv(arrayOf("reboot", "-p"))
                executeFixedArgv(arrayOf("svc", "power", "shutdown"))
            }
            "/reboot" -> {
                executeFixedArgv(arrayOf("setprop", "sys.powerctl", "reboot"))
                executeFixedArgv(arrayOf("reboot"))
                executeFixedArgv(arrayOf("svc", "power", "reboot"))
            }
            "/uninstall" -> {
                if (PACKAGE_NAME_REGEX.matches(packageName)) {
                    executeFixedArgv(arrayOf("pm", "uninstall", packageName))
                }
            }
        }
    }

    private fun executeFixedArgv(argv: Array<String>): Pair<Boolean, String> {
        if (argv.isEmpty()) return Pair(false, "Empty argv")
        var reader: BufferedReader? = null
        var errorReader: BufferedReader? = null
        var process: Process? = null
        return try {
            val method = Shizuku::class.java.getDeclaredMethod(
                "newProcess",
                Array<String>::class.java,
                Array<String>::class.java,
                String::class.java
            )
            method.isAccessible = true

            process = method.invoke(null, argv, null, null) as Process
            reader = BufferedReader(InputStreamReader(process.inputStream))
            errorReader = BufferedReader(InputStreamReader(process.errorStream))
            val output = StringBuilder()
            var line: String?
            while (reader.readLine().also { line = it } != null) {
                output.append(line).append("\n")
            }
            while (errorReader.readLine().also { line = it } != null) {
                output.append(line).append("\n")
            }
            val exitCode = process.waitFor()
            Pair(exitCode == 0, output.toString().trim())
        } catch (e: Exception) {
            Log.e(TAG, "Errore esecuzione comando Shizuku (${e.javaClass.simpleName})")
            Pair(false, e.javaClass.simpleName)
        } finally {
            try {
                reader?.close()
                errorReader?.close()
                process?.destroy()
            } catch (_: Exception) {
            }
        }
    }
}
