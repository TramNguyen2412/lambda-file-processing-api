package com.shm.responder

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import com.google.firebase.messaging.FirebaseMessaging

class MainActivity : AppCompatActivity() {

    private lateinit var apiUrlInput: EditText
    private lateinit var workspaceIdInput: EditText
    private lateinit var jwtInput: EditText
    private lateinit var statusText: TextView
    private lateinit var incidentContainer: LinearLayout

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)

        apiUrlInput = findViewById(R.id.apiUrlInput)
        workspaceIdInput = findViewById(R.id.workspaceIdInput)
        jwtInput = findViewById(R.id.jwtInput)
        statusText = findViewById(R.id.statusText)
        incidentContainer = findViewById(R.id.incidentContainer)

        val prefs = getSharedPreferences("shm_prefs", Context.MODE_PRIVATE)
        apiUrlInput.setText(prefs.getString("api_base_url", "https://d2fot19x1jnhff.cloudfront.net"))
        workspaceIdInput.setText(prefs.getString("workspace_id", ""))
        jwtInput.setText(prefs.getString("jwt_token", ""))

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            ActivityCompat.requestPermissions(this, arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1001)
        }

        findViewById<Button>(R.id.registerDeviceBtn).setOnClickListener {
            savePrefs()
            FirebaseMessaging.getInstance().token.addOnSuccessListener { fcmToken ->
                runAsync {
                    client().registerDeviceToken(fcmToken)
                    runOnUiThread {
                        statusText.text = getString(R.string.device_registered)
                    }
                }
            }.addOnFailureListener {
                Toast.makeText(this, "FCM token unavailable: ${it.message}", Toast.LENGTH_SHORT).show()
            }
        }

        findViewById<Button>(R.id.refreshIncidentsBtn).setOnClickListener {
            savePrefs()
            loadIncidents()
        }
    }

    private fun savePrefs() {
        getSharedPreferences("shm_prefs", Context.MODE_PRIVATE).edit()
            .putString("api_base_url", apiUrlInput.text.toString().trim())
            .putString("workspace_id", workspaceIdInput.text.toString().trim())
            .putString("jwt_token", jwtInput.text.toString().trim())
            .apply()
    }

    private fun client(): ShmApiClient = ShmApiClient(
        apiUrlInput.text.toString().trim(),
        jwtInput.text.toString().trim(),
    )

    private fun loadIncidents() {
        val wsId = workspaceIdInput.text.toString().trim()
        if (wsId.isEmpty()) return
        runAsync {
            val incidents = client().listOpenIncidents(wsId)
            runOnUiThread {
                incidentContainer.removeAllViews()
                statusText.text = "Loaded ${incidents.size} open incident(s)"
                for (inc in incidents) {
                    val row = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(0, 12, 0, 12) }
                    val label = TextView(this).apply {
                        text = "[${inc.severity.uppercase()}] ${inc.title} (${inc.status})"
                    }
                    val ackBtn = Button(this).apply {
                        text = if (inc.acknowledged) "Acknowledged" else "Acknowledge"
                        isEnabled = !inc.acknowledged
                        setOnClickListener {
                            runAsync {
                                client().acknowledgeIncident(wsId, inc.incidentId)
                                loadIncidents()
                            }
                        }
                    }
                    val resolveBtn = Button(this).apply {
                        text = "Resolve"
                        setOnClickListener {
                            runAsync {
                                client().resolveIncident(wsId, inc.incidentId)
                                loadIncidents()
                            }
                        }
                    }
                    row.addView(label)
                    row.addView(ackBtn)
                    row.addView(resolveBtn)
                    incidentContainer.addView(row)
                }
            }
        }
    }

    private fun runAsync(block: () -> Unit) {
        Thread {
            runCatching(block).onFailure { err ->
                runOnUiThread { statusText.text = "Error: ${err.message}" }
            }
        }.start()
    }
}
