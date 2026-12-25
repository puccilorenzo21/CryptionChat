package com.lollo1344.cryptionchat

import android.content.Intent
import android.os.Bundle
import android.widget.Toast
import com.lollo1344.cryptionchat.databinding.ActivityResetPasswordBinding
import retrofit2.Call
import retrofit2.Callback
import retrofit2.Response

// CORREZIONE: Eredita da BaseActivity invece di AppCompatActivity
class ResetPasswordActivity : BaseActivity() {

    private lateinit var binding: ActivityResetPasswordBinding
    private var userEmail: String? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        binding = ActivityResetPasswordBinding.inflate(layoutInflater)
        setContentView(binding.root)

        userEmail = intent.getStringExtra("USER_EMAIL")
        if (userEmail == null) {
            Toast.makeText(this, getString(R.string.reset_email_missing), Toast.LENGTH_LONG).show()
            finish()
            return
        }

        binding.toolbar.setNavigationOnClickListener {
            onBackPressedDispatcher.onBackPressed()
        }

        binding.buttonResetPassword.setOnClickListener {
            val code = binding.editTextCode.text.toString().trim()
            val newPassword = binding.editTextNewPassword.text.toString()

            if (code.length != 6) {
                Toast.makeText(this, getString(R.string.code_must_be_6_digits), Toast.LENGTH_SHORT).show()
                return@setOnClickListener
            }
            if (newPassword.length < 8) {
                Toast.makeText(
                    this,
                    if (java.util.Locale.getDefault().language.equals("it", ignoreCase = true)) {
                        "La password deve contenere almeno 8 caratteri"
                    } else {
                        "Password must be at least 8 characters"
                    },
                    Toast.LENGTH_SHORT
                ).show()
                return@setOnClickListener
            }

            submitNewPassword(userEmail!!, code, newPassword)
        }
    }

    private fun submitNewPassword(email: String, code: String, newPassword: String) {
        ApiClient.instance.submitPasswordReset(email = email, code = code, newPassword = newPassword)
            .enqueue(object : Callback<BaseResponse> {
                override fun onResponse(call: Call<BaseResponse>, response: Response<BaseResponse>) {
                    if (response.isSuccessful && response.body()?.status == "success") {
                        Toast.makeText(this@ResetPasswordActivity, response.body()?.message, Toast.LENGTH_LONG).show()
                        val intent = Intent(this@ResetPasswordActivity, LoginActivity::class.java).apply {
                            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK
                        }
                        startActivity(intent)
                        finish()
                    } else {
                        Toast.makeText(this@ResetPasswordActivity, getString(R.string.error_prefix, response.body()?.message ?: ""), Toast.LENGTH_LONG).show()
                    }
                }

                override fun onFailure(call: Call<BaseResponse>, t: Throwable) {
                    Toast.makeText(this@ResetPasswordActivity, getString(R.string.error_network_msg, t.message ?: ""), Toast.LENGTH_LONG).show()
                }
            })
    }
}