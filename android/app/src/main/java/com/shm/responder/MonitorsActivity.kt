package com.shm.responder

import android.content.Intent
import android.graphics.Typeface
import android.os.Bundle
import android.view.View
import android.widget.ImageButton
import android.widget.LinearLayout
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.swiperefreshlayout.widget.SwipeRefreshLayout

class MonitorsActivity : AppCompatActivity() {

    private lateinit var session: AppSessionManager
    private lateinit var swipeRefresh: SwipeRefreshLayout
    private lateinit var listContainer: LinearLayout
    private lateinit var errorText: TextView

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_monitors)
        session = AppSessionManager(this)
        swipeRefresh = findViewById(R.id.monitorsSwipeRefresh)
        listContainer = findViewById(R.id.monitorsListContainer)
        errorText = findViewById(R.id.monitorsErrorText)

        findViewById<ImageButton>(R.id.monitorsBackBtn).setOnClickListener { finish() }
        swipeRefresh.setOnRefreshListener { loadMonitors() }
        loadMonitors()
    }

    private fun loadMonitors() {
        val wsId = session.store.getWorkspaceId() ?: return
        swipeRefresh.isRefreshing = true
        errorText.visibility = View.GONE
        Thread {
            runCatching { session.apiClient().listMonitors(wsId) }
                .onSuccess { list ->
                    runOnUiThread {
                        swipeRefresh.isRefreshing = false
                        renderMonitors(list)
                    }
                }
                .onFailure { err ->
                    runOnUiThread {
                        swipeRefresh.isRefreshing = false
                        if (err is UnauthorizedException) {
                            session.signOut()
                            startActivity(Intent(this, AuthActivity::class.java))
                            finish()
                            return@runOnUiThread
                        }
                        errorText.text = err.message ?: "Failed to load monitors"
                        errorText.visibility = View.VISIBLE
                    }
                }
        }.start()
    }

    private fun renderMonitors(list: List<MonitorItem>) {
        listContainer.removeAllViews()
        if (list.isEmpty()) {
            listContainer.addView(UiHelpers.makeEmptyState(this, "No monitors configured in this workspace."))
            return
        }
        list.forEach { m ->
            val card = UiHelpers.makeRoundedCard(this, bottomMarginDp = 10)
            val row = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
            val titleTv = TextView(this).apply {
                text = m.name
                setTextColor(ContextCompat.getColor(context, R.color.shm_text))
                textSize = 15f
                setTypeface(null, Typeface.BOLD)
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
            }
            val displayStatus = if (m.monitorStatus == "paused") "PAUSED" else m.lastStatus.uppercase()
            val (bg, fg) = UiHelpers.statusColors(displayStatus)
            val pill = UiHelpers.makePill(this, displayStatus, bg, fg)
            row.addView(titleTv)
            row.addView(pill)

            val urlTv = TextView(this).apply {
                text = "${m.httpMethod} ${m.url}"
                setTextColor(ContextCompat.getColor(context, R.color.shm_blue_dark))
                textSize = 12f
                setPadding(0, UiHelpers.dp(context, 4), 0, UiHelpers.dp(context, 2))
            }
            val metaTv = TextView(this).apply {
                val checked = if (m.lastCheckedAt.isNullOrBlank()) "never" else UiHelpers.formatRelativeTime(m.lastCheckedAt)
                text = "${m.serviceName} • Every ${m.intervalSeconds}s • Last check: $checked"
                setTextColor(ContextCompat.getColor(context, R.color.shm_muted))
                textSize = 11f
            }

            card.addView(row)
            card.addView(urlTv)
            card.addView(metaTv)
            listContainer.addView(card)
        }
    }
}
