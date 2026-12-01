package com.shm.responder

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.fragment.app.Fragment
import com.google.android.material.bottomnavigation.BottomNavigationView

class MainActivity : AppCompatActivity() {

    private lateinit var session: AppSessionManager
    private lateinit var bottomNav: BottomNavigationView
    private lateinit var topbarWsChip: TextView

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        session = AppSessionManager(this)

        if (!session.store.hasSession()) {
            startActivity(Intent(this, AuthActivity::class.java))
            finish()
            return
        }
        if (session.store.getWorkspaceId().isNullOrBlank()) {
            startActivity(Intent(this, WorkspacePickerActivity::class.java))
            finish()
            return
        }

        setContentView(R.layout.activity_main)
        topbarWsChip = findViewById(R.id.topbarWsChip)
        bottomNav = findViewById(R.id.bottomNav)

        updateTopbarWorkspace()
        topbarWsChip.setOnClickListener {
            startActivity(Intent(this, WorkspacePickerActivity::class.java))
        }

        requestNotificationPermissionIfNeeded()
        session.ensureFcmRegistered()

        bottomNav.setOnItemSelectedListener { item ->
            val fragment: Fragment = when (item.itemId) {
                R.id.nav_dashboard -> DashboardFragment()
                R.id.nav_incidents -> IncidentsFragment()
                R.id.nav_notifications -> NotificationsFragment()
                R.id.nav_settings -> SettingsFragment()
                else -> DashboardFragment()
            }
            supportFragmentManager.beginTransaction()
                .replace(R.id.mainFragmentContainer, fragment)
                .commit()
            true
        }

        if (savedInstanceState == null) {
            bottomNav.selectedItemId = R.id.nav_dashboard
        }
        handleDeepLinkIntent(intent)
    }

    override fun onResume() {
        super.onResume()
        updateTopbarWorkspace()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleDeepLinkIntent(intent)
    }

    private fun updateTopbarWorkspace() {
        if (::topbarWsChip.isInitialized) {
            topbarWsChip.text = "${session.store.getWorkspaceName()} ▾"
        }
    }

    fun switchToTab(menuItemId: Int) {
        if (::bottomNav.isInitialized) {
            bottomNav.selectedItemId = menuItemId
        }
    }

    private fun handleDeepLinkIntent(intent: Intent?) {
        val incidentId = intent?.getStringExtra(ShmFirebaseMessagingService.EXTRA_INCIDENT_ID).orEmpty()
        val wsId = intent?.getStringExtra(ShmFirebaseMessagingService.EXTRA_WORKSPACE_ID)
            ?.takeIf { it.isNotBlank() } ?: session.store.getWorkspaceId().orEmpty()
        val notifId = intent?.getStringExtra(ShmFirebaseMessagingService.EXTRA_NOTIFICATION_ID).orEmpty()

        if (notifId.isNotBlank()) {
            Thread { runCatching { session.apiClient().markNotificationRead(notifId) } }.start()
        }
        if (incidentId.isNotBlank() && wsId.isNotBlank()) {
            val detailIntent = Intent(this, IncidentDetailActivity::class.java).apply {
                putExtra(IncidentDetailActivity.EXTRA_WORKSPACE_ID, wsId)
                putExtra(IncidentDetailActivity.EXTRA_INCIDENT_ID, incidentId)
            }
            startActivity(detailIntent)
            intent?.removeExtra(ShmFirebaseMessagingService.EXTRA_INCIDENT_ID)
        }
    }

    private fun requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            ActivityCompat.requestPermissions(this, arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1001)
        }
    }
}
