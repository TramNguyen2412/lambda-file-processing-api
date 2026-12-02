package com.shm.responder

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.MotionEvent
import android.view.View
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
    private lateinit var inAppBanner: View
    private lateinit var inAppBannerTitle: TextView
    private lateinit var inAppBannerBody: TextView
    private val bannerHandler = Handler(Looper.getMainLooper())
    private var lastBannerNotifId: String? = null
    private val hideBannerRunnable = Runnable { hideInAppBanner() }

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
        inAppBanner = findViewById(R.id.inAppBanner)
        inAppBannerTitle = findViewById(R.id.inAppBannerTitle)
        inAppBannerBody = findViewById(R.id.inAppBannerBody)
        UiHelpers.applySafeInsets(
            findViewById(R.id.mainRoot),
            topView = findViewById(R.id.mainTopBar),
            bottomView = bottomNav,
        )
        findViewById<View>(R.id.inAppBannerDismiss).setOnClickListener { hideInAppBanner() }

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

    fun maybeShowInAppBanner(notif: NotificationItem) {
        if (!::inAppBanner.isInitialized) return
        if (lastBannerNotifId == notif.notificationId) return
        lastBannerNotifId = notif.notificationId

        inAppBannerTitle.text = notif.title
        inAppBannerBody.text = notif.body
        inAppBanner.visibility = View.VISIBLE
        inAppBanner.translationY = -UiHelpers.dp(this, 80).toFloat()
        inAppBanner.animate().translationY(0f).setDuration(220).start()

        var downY = 0f
        inAppBanner.setOnTouchListener { v, event ->
            when (event.actionMasked) {
                MotionEvent.ACTION_DOWN -> downY = event.y
                MotionEvent.ACTION_UP -> {
                    if (downY - event.y > UiHelpers.dp(this, 24)) {
                        hideInAppBanner()
                        return@setOnTouchListener true
                    }
                    v.performClick()
                }
            }
            false
        }
        inAppBanner.setOnClickListener {
            hideInAppBanner()
            Thread { runCatching { session.apiClient().markNotificationRead(notif.notificationId) } }.start()
            val wsId = notif.workspaceId.ifBlank { session.store.getWorkspaceId().orEmpty() }
            if (!notif.incidentId.isNullOrBlank() && wsId.isNotBlank()) {
                startActivity(
                    Intent(this, IncidentDetailActivity::class.java).apply {
                        putExtra(IncidentDetailActivity.EXTRA_WORKSPACE_ID, wsId)
                        putExtra(IncidentDetailActivity.EXTRA_INCIDENT_ID, notif.incidentId)
                    },
                )
            } else if (notif.type.equals("MONITOR_STATUS_CHANGED", ignoreCase = true)) {
                startActivity(Intent(this, MonitorsActivity::class.java))
            } else {
                switchToTab(R.id.nav_notifications)
            }
        }
        bannerHandler.removeCallbacks(hideBannerRunnable)
        bannerHandler.postDelayed(hideBannerRunnable, 6000)
    }

    private fun hideInAppBanner() {
        if (!::inAppBanner.isInitialized || inAppBanner.visibility != View.VISIBLE) return
        bannerHandler.removeCallbacks(hideBannerRunnable)
        inAppBanner.animate()
            .translationY(-UiHelpers.dp(this, 80).toFloat())
            .setDuration(180)
            .withEndAction { inAppBanner.visibility = View.GONE }
            .start()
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
