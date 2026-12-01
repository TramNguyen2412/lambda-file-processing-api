package com.shm.responder

import android.content.Intent
import android.os.Bundle
import android.view.View
import android.widget.ProgressBar
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import com.google.android.material.button.MaterialButton
import com.google.android.material.textfield.TextInputEditText
import com.google.android.material.textfield.TextInputLayout

class AuthActivity : AppCompatActivity() {

    private enum class Mode { LOGIN, SIGNUP, CONFIRM }

    private var mode = Mode.LOGIN
    private lateinit var session: AppSessionManager

    private lateinit var titleText: TextView
    private lateinit var errorText: TextView
    private lateinit var infoText: TextView
    private lateinit var nameLayout: TextInputLayout
    private lateinit var nameInput: TextInputEditText
    private lateinit var emailInput: TextInputEditText
    private lateinit var passwordLayout: TextInputLayout
    private lateinit var passwordInput: TextInputEditText
    private lateinit var codeLayout: TextInputLayout
    private lateinit var codeInput: TextInputEditText
    private lateinit var submitBtn: MaterialButton
    private lateinit var switchModeBtn: TextView
    private lateinit var progress: ProgressBar

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        session = AppSessionManager(this)

        if (session.store.hasSession()) {
            proceedAfterAuth()
            return
        }

        setContentView(R.layout.activity_auth)
        titleText = findViewById(R.id.authTitle)
        errorText = findViewById(R.id.authErrorText)
        infoText = findViewById(R.id.authInfoText)
        nameLayout = findViewById(R.id.nameLayout)
        nameInput = findViewById(R.id.nameInput)
        emailInput = findViewById(R.id.emailInput)
        passwordLayout = findViewById(R.id.passwordLayout)
        passwordInput = findViewById(R.id.passwordInput)
        codeLayout = findViewById(R.id.codeLayout)
        codeInput = findViewById(R.id.codeInput)
        submitBtn = findViewById(R.id.authSubmitBtn)
        switchModeBtn = findViewById(R.id.authSwitchModeBtn)
        progress = findViewById(R.id.authProgress)

        renderMode()

        submitBtn.setOnClickListener { handleSubmit() }
        switchModeBtn.setOnClickListener {
            errorText.visibility = View.GONE
            infoText.visibility = View.GONE
            mode = if (mode == Mode.LOGIN) Mode.SIGNUP else Mode.LOGIN
            renderMode()
        }
    }

    private fun renderMode() {
        when (mode) {
            Mode.LOGIN -> {
                titleText.text = "Welcome Back!"
                nameLayout.visibility = View.GONE
                passwordLayout.visibility = View.VISIBLE
                codeLayout.visibility = View.GONE
                submitBtn.text = "Sign In"
                switchModeBtn.text = "Don't have an account? Sign Up"
            }
            Mode.SIGNUP -> {
                titleText.text = "Create Account"
                nameLayout.visibility = View.VISIBLE
                passwordLayout.visibility = View.VISIBLE
                codeLayout.visibility = View.GONE
                submitBtn.text = "Create Account"
                switchModeBtn.text = "Already have an account? Sign In"
            }
            Mode.CONFIRM -> {
                titleText.text = "Confirm Email"
                nameLayout.visibility = View.GONE
                passwordLayout.visibility = View.GONE
                codeLayout.visibility = View.VISIBLE
                submitBtn.text = "Verify Email"
                switchModeBtn.text = "Back to Sign In"
            }
        }
    }

    private fun setLoading(loading: Boolean) {
        submitBtn.isEnabled = !loading
        progress.visibility = if (loading) View.VISIBLE else View.GONE
    }

    private fun handleSubmit() {
        errorText.visibility = View.GONE
        infoText.visibility = View.GONE
        val email = emailInput.text?.toString()?.trim().orEmpty()
        val password = passwordInput.text?.toString().orEmpty()
        val name = nameInput.text?.toString()?.trim().orEmpty()
        val code = codeInput.text?.toString()?.trim().orEmpty()

        if (email.isBlank() || !email.contains("@")) {
            errorText.text = "Please enter a valid email address."
            errorText.visibility = View.VISIBLE
            return
        }
        if (mode != Mode.CONFIRM && password.length < 8) {
            errorText.text = "Password must be at least 8 characters."
            errorText.visibility = View.VISIBLE
            return
        }
        if (mode == Mode.SIGNUP && name.isBlank()) {
            errorText.text = "Please enter your full name."
            errorText.visibility = View.VISIBLE
            return
        }
        if (mode == Mode.CONFIRM && code.isBlank()) {
            errorText.text = "Please enter the verification code from your email."
            errorText.visibility = View.VISIBLE
            return
        }

        setLoading(true)
        Thread {
            runCatching {
                when (mode) {
                    Mode.LOGIN -> {
                        val res = session.cognito.signIn(email, password)
                        session.store.saveAuthSession(
                            idToken = res.idToken,
                            refreshToken = res.refreshToken,
                            expiresInSeconds = res.expiresIn,
                            email = res.email,
                            displayName = res.displayName,
                            userId = res.userId,
                        )
                    }
                    Mode.SIGNUP -> {
                        session.cognito.signUp(email, password, name)
                    }
                    Mode.CONFIRM -> {
                        session.cognito.confirmSignUp(email, code)
                    }
                }
            }.onSuccess {
                runOnUiThread {
                    setLoading(false)
                    when (mode) {
                        Mode.LOGIN -> proceedAfterAuth()
                        Mode.SIGNUP -> {
                            mode = Mode.CONFIRM
                            renderMode()
                            infoText.text = "Verification code sent to $email."
                            infoText.visibility = View.VISIBLE
                        }
                        Mode.CONFIRM -> {
                            mode = Mode.LOGIN
                            renderMode()
                            infoText.text = "Email verified! Please sign in."
                            infoText.visibility = View.VISIBLE
                        }
                    }
                }
            }.onFailure { err ->
                runOnUiThread {
                    setLoading(false)
                    errorText.text = err.message ?: "Authentication error"
                    errorText.visibility = View.VISIBLE
                }
            }
        }.start()
    }

    private fun proceedAfterAuth() {
        val next = if (session.store.getWorkspaceId().isNullOrBlank()) {
            Intent(this, WorkspacePickerActivity::class.java)
        } else {
            Intent(this, MainActivity::class.java)
        }
        startActivity(next)
        finish()
    }
}
