package com.shm.responder

import android.content.Intent
import android.graphics.Typeface
import android.os.Bundle
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import androidx.core.content.ContextCompat
import androidx.fragment.app.Fragment
import androidx.swiperefreshlayout.widget.SwipeRefreshLayout
import com.google.android.material.button.MaterialButton

class DashboardFragment : Fragment() {

    private lateinit var session: AppSessionManager
    private lateinit var swipeRefresh: SwipeRefreshLayout
    private lateinit var errorText: TextView
    private lateinit var wsSummaryText: TextView
    private lateinit var monitorTotalText: TextView
    private lateinit var monitorUpText: TextView
    private lateinit var monitorPausedText: TextView
    private lateinit var monitorDownText: TextView
    private lateinit var monitorHealthPct: TextView
    private lateinit var monitorHealthBar: ProgressBar
    private lateinit var incidentTotalText: TextView
    private lateinit var incidentOpenText: TextView
    private lateinit var incidentCritText: TextView
    private lateinit var incidentResolvedText: TextView
    private lateinit var recentContainer: LinearLayout

    override fun onCreateView(inflater: LayoutInflater, container: ViewGroup?, savedInstanceState: Bundle?): View {
        return inflater.inflate(R.layout.fragment_dashboard, container, false)
    }

    override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
        super.onViewCreated(view, savedInstanceState)
        session = AppSessionManager(requireContext())
        swipeRefresh = view.findViewById(R.id.dashSwipeRefresh)
        errorText = view.findViewById(R.id.dashErrorText)
        wsSummaryText = view.findViewById(R.id.dashWsSummary)
        monitorTotalText = view.findViewById(R.id.dashMonitorTotal)
        monitorUpText = view.findViewById(R.id.dashMonitorUp)
        monitorPausedText = view.findViewById(R.id.dashMonitorPaused)
        monitorDownText = view.findViewById(R.id.dashMonitorDown)
        monitorHealthPct = view.findViewById(R.id.dashMonitorHealthPct)
        monitorHealthBar = view.findViewById(R.id.dashMonitorHealthBar)
        incidentTotalText = view.findViewById(R.id.dashIncidentTotal)
        incidentOpenText = view.findViewById(R.id.dashIncidentOpen)
        incidentCritText = view.findViewById(R.id.dashIncidentCrit)
        incidentResolvedText = view.findViewById(R.id.dashIncidentResolved)
        recentContainer = view.findViewById(R.id.dashRecentIncidentsContainer)

        wsSummaryText.text = "Workspace: ${session.store.getWorkspaceName()} (${session.store.getWorkspaceRole()})"
        swipeRefresh.setOnRefreshListener { loadDashboard() }

        view.findViewById<View>(R.id.dashMonitorsCard).setOnClickListener {
            startActivity(Intent(requireContext(), MonitorsActivity::class.java))
        }
        view.findViewById<View>(R.id.dashIncidentsCard).setOnClickListener {
            (activity as? MainActivity)?.switchToTab(R.id.nav_incidents)
        }
        view.findViewById<MaterialButton>(R.id.shortcutMonitorsBtn).setOnClickListener {
            startActivity(Intent(requireContext(), MonitorsActivity::class.java))
        }
        view.findViewById<MaterialButton>(R.id.shortcutIncidentsBtn).setOnClickListener {
            (activity as? MainActivity)?.switchToTab(R.id.nav_incidents)
        }
        view.findViewById<MaterialButton>(R.id.shortcutNotifsBtn).setOnClickListener {
            (activity as? MainActivity)?.switchToTab(R.id.nav_notifications)
        }
        view.findViewById<TextView>(R.id.dashViewAllIncidents).setOnClickListener {
            (activity as? MainActivity)?.switchToTab(R.id.nav_incidents)
        }

        loadDashboard()
    }

    override fun onResume() {
        super.onResume()
        if (::wsSummaryText.isInitialized) {
            wsSummaryText.text = "Workspace: ${session.store.getWorkspaceName()} (${session.store.getWorkspaceRole()})"
        }
    }

    private fun loadDashboard() {
        val wsId = session.store.getWorkspaceId() ?: return
        swipeRefresh.isRefreshing = true
        errorText.visibility = View.GONE
        Thread {
            runCatching {
                val api = session.apiClient()
                val monitors = api.listMonitors(wsId)
                val incidents = api.listIncidents(wsId)
                monitors to incidents
            }.onSuccess { (monitors, incidents) ->
                if (!isAdded) return@onSuccess
                requireActivity().runOnUiThread {
                    swipeRefresh.isRefreshing = false
                    renderMetrics(monitors, incidents)
                }
            }.onFailure { err ->
                if (!isAdded) return@onFailure
                requireActivity().runOnUiThread {
                    swipeRefresh.isRefreshing = false
                    if (err is UnauthorizedException) {
                        session.signOut()
                        startActivity(Intent(requireContext(), AuthActivity::class.java))
                        requireActivity().finish()
                        return@runOnUiThread
                    }
                    errorText.text = err.message ?: "Unable to load dashboard data"
                    errorText.visibility = View.VISIBLE
                }
            }
        }.start()
    }

    private fun renderMetrics(monitors: List<MonitorItem>, incidents: List<IncidentSummary>) {
        val totalM = monitors.size
        val pausedM = monitors.count { it.monitorStatus.equals("paused", ignoreCase = true) }
        val downM = monitors.count {
            it.monitorStatus.equals("active", ignoreCase = true) &&
                it.lastStatus.equals("down", ignoreCase = true)
        }
        val upM = (totalM - pausedM - downM).coerceAtLeast(0)
        monitorTotalText.text = "$totalM Total"
        monitorUpText.text = upM.toString()
        monitorPausedText.text = pausedM.toString()
        monitorDownText.text = downM.toString()
        val activeTotal = upM + downM
        if (activeTotal > 0) {
            val pct = (upM * 100) / activeTotal
            monitorHealthPct.text = "$pct%"
            monitorHealthPct.setTextColor(
                ContextCompat.getColor(
                    requireContext(),
                    if (pct >= 99) R.color.shm_ok_text else if (pct >= 80) R.color.shm_warn_text else R.color.shm_danger_text,
                ),
            )
            monitorHealthBar.progress = pct
        } else {
            monitorHealthPct.text = "—"
            monitorHealthBar.progress = 0
        }

        val openInc = incidents.filter { it.status != "resolved" }
        val critInc = openInc.count { it.severity.equals("sev1", ignoreCase = true) }
        val resolvedInc = incidents.count { it.status == "resolved" }
        incidentTotalText.text = "${openInc.size} Active"
        incidentOpenText.text = openInc.size.toString()
        incidentCritText.text = critInc.toString()
        incidentResolvedText.text = resolvedInc.toString()

        recentContainer.removeAllViews()
        val recent = incidents.take(5)
        if (recent.isEmpty()) {
            recentContainer.addView(UiHelpers.makeEmptyState(requireContext(), "No incidents in this workspace yet."))
            return
        }

        val wsId = session.store.getWorkspaceId().orEmpty()
        recent.forEach { inc ->
            val card = UiHelpers.makeRoundedCard(requireContext(), bottomMarginDp = 10)
            val badgeRow = LinearLayout(requireContext()).apply { orientation = LinearLayout.HORIZONTAL }
            val (sevBg, sevFg) = UiHelpers.severityColors(inc.severity)
            val sevPill = UiHelpers.makePill(requireContext(), inc.severity.uppercase(), sevBg, sevFg)
            val (stBg, stFg) = UiHelpers.statusColors(inc.status)
            val stPill = UiHelpers.makePill(requireContext(), inc.status.uppercase(), stBg, stFg).apply {
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.WRAP_CONTENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT,
                ).apply { marginStart = UiHelpers.dp(requireContext(), 8) }
            }
            badgeRow.addView(sevPill)
            badgeRow.addView(stPill)

            val titleTv = TextView(requireContext()).apply {
                text = inc.title
                setTextColor(ContextCompat.getColor(context, R.color.shm_text))
                textSize = 15f
                setTypeface(null, Typeface.BOLD)
                setPadding(0, UiHelpers.dp(context, 8), 0, UiHelpers.dp(context, 4))
            }
            val metaTv = TextView(requireContext()).apply {
                text = listOfNotNull(inc.serviceName.takeIf { it.isNotBlank() }, UiHelpers.formatRelativeTime(inc.createdAt))
                    .joinToString(" • ")
                setTextColor(ContextCompat.getColor(context, R.color.shm_muted))
                textSize = 12f
            }

            card.addView(badgeRow)
            card.addView(titleTv)
            card.addView(metaTv)
            card.setOnClickListener {
                startActivity(
                    Intent(requireContext(), IncidentDetailActivity::class.java).apply {
                        putExtra(IncidentDetailActivity.EXTRA_WORKSPACE_ID, wsId)
                        putExtra(IncidentDetailActivity.EXTRA_INCIDENT_ID, inc.incidentId)
                    },
                )
            }
            recentContainer.addView(card)
        }
    }
}
