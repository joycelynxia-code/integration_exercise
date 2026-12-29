package com.example.aprilwebview

import android.os.Bundle
import android.text.InputType
import android.util.Log
import android.view.Gravity
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.widget.Button
import android.widget.CheckBox
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import kotlin.concurrent.thread

// Stand-in for the partner's native screen: asks the dev server for a
// fresh userAuthCode, then opens april in AprilWebViewActivity.
class MainActivity : AppCompatActivity() {
    private lateinit var emailInput: EditText
    private lateinit var startButton: Button
    private lateinit var statusText: TextView
    private lateinit var wrapContentCheckbox: CheckBox
    private lateinit var partialScreenCheckbox: CheckBox

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val padding = (24 * resources.displayMetrics.density).toInt()
        emailInput = EditText(this).apply {
            hint = getString(R.string.email_hint)
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS
        }
        startButton = Button(this).apply {
            text = getString(R.string.start_filing)
            setOnClickListener { startFiling() }
        }
        statusText = TextView(this)
        wrapContentCheckbox = CheckBox(this).apply {
            text = getString(R.string.repro_wrap_content)
        }
        partialScreenCheckbox = CheckBox(this).apply {
            text = getString(R.string.partial_screen)
        }
        // The two layouts are alternatives, so checking one clears the other.
        wrapContentCheckbox.setOnCheckedChangeListener { _, checked ->
            if (checked) partialScreenCheckbox.isChecked = false
        }
        partialScreenCheckbox.setOnCheckedChangeListener { _, checked ->
            if (checked) wrapContentCheckbox.isChecked = false
        }

        setContentView(LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setPadding(padding, padding, padding, padding)
            addView(emailInput, MATCH_PARENT, WRAP_CONTENT)
            addView(wrapContentCheckbox, MATCH_PARENT, WRAP_CONTENT)
            addView(partialScreenCheckbox, MATCH_PARENT, WRAP_CONTENT)
            addView(startButton, MATCH_PARENT, WRAP_CONTENT)
            addView(statusText, MATCH_PARENT, WRAP_CONTENT)
        })
    }

    private fun startFiling() {
        val email = emailInput.text.toString().trim()
        if (email.isEmpty()) {
            statusText.text = getString(R.string.email_required)
            return
        }

        startButton.isEnabled = false
        statusText.text = getString(R.string.fetching_code)

        thread {
            val result = runCatching { fetchUserAuthCode(email) }
            runOnUiThread {
                startButton.isEnabled = true
                result
                    .onSuccess { code ->
                        statusText.text = ""
                        startActivity(
                            AprilWebViewActivity.intent(
                                this,
                                code,
                                wrapContentRepro = wrapContentCheckbox.isChecked,
                                partialScreen = partialScreenCheckbox.isChecked,
                            )
                        )
                    }
                    .onFailure { e ->
                        Log.e(TAG, "Failed to fetch userAuthCode", e)
                        statusText.text = getString(R.string.fetch_failed, e.message)
                    }
            }
        }
    }

    // Same call the web app makes in authorizeUser() (src/lib/aprilApi.ts).
    private fun fetchUserAuthCode(email: String): String {
        val conn = URL("${BuildConfig.DEV_SERVER_URL}/api/user-auth-code")
            .openConnection() as HttpURLConnection
        try {
            conn.requestMethod = "POST"
            conn.doOutput = true
            conn.connectTimeout = 10_000
            conn.readTimeout = 30_000
            conn.setRequestProperty("Content-Type", "application/json")
            conn.outputStream.use {
                it.write(JSONObject().put("userId", email).toString().toByteArray())
            }

            val ok = conn.responseCode in 200..299
            val body = (if (ok) conn.inputStream else conn.errorStream)
                ?.bufferedReader()?.use { it.readText() }
                .orEmpty()
            if (!ok) throw IOException("HTTP ${conn.responseCode}: $body")

            val code = JSONObject(body).optString("userAuthCode")
            if (code.isEmpty()) throw IOException("No userAuthCode in response: $body")
            return code
        } finally {
            conn.disconnect()
        }
    }

    companion object {
        private const val TAG = "AprilMain"
    }
}
