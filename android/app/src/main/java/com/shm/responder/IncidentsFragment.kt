package com.shm.responder

import android.content.Intent
import android.graphics.Typeface
import android.os.Bundle
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.LinearLayout
import android.widget.TextView
import androidx.core.content.ContextCompat
import androidx.fragment.app.Fragment
import androidx.swiperefreshlayout.widget.SwipeRefreshLayout
import com.google.android.material.chip.ChipGroup

class IncidentsFragment : Fragment() {

    private lateinit var session: AppSessionManager
    private lateinit var swipeRefresh: SwipeRefreshLayout
    private lateinit var listContainer: LinearLayout
    private lateinit var errorText: TextView
    private lateinit var filterGroup: ChipGroup
    private var allIncidents: List<IncidentSummary> = emptyList()

    override fun onCreateView(inflater: LayoutInflater, container: ViewGroup?, savedInstanceState: Bundle?): View {
        return inflater.inflate(R.layout.fragment_incidents, container, false)
    }

    override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
        super.onViewCreated(view, savedInstanceState)
        session = AppSessionManager(requireContext())
        swipeRefresh = view.findViewById(R.id.incSwipeRefresh)
        listContainer = view.findViewById(R.id.incListContainer)
        errorText = view.findViewById(R.id.incErrorText)
        filterGroup = view.findViewById(R.id.incFilterGroup)

        swipeRefresh.setOnRefreshListener { loadIncidents() }
        filterGroup.setOnCheckedStateChangeListener { _, _ -> renderList() }
        loadIncidents()
    }

    override fun onResume() {
        super.onResume()
        if (::session.isInitialized) {
            loadIncidents()
        }
    }

    private fun loadIncidents() {
        val wsId = session.store.getWorkspaceId() ?: return
        if (allIncidents.isEmpty()) {
            listContainer.removeAllViews()
            repeat(3) { listContainer.addView(UiHelpers.makeSkeletonCard(requireContext())) }
        }
        swipeRefresh.isRefreshing = true
        errorText.visibility = View.GONE
        Thread {
            runCatching { session.apiClient().listIncidents(wsId) }
                .onSuccess { list ->
                    if (!isAdded) return@onSuccess
                    requireActivity().runOnUiThread {
                        swipeRefresh.isRefreshing = false
                        allIncidents = list
                        renderList()
                    }
                }
                .onFailure { err ->
                    if (!isAdded) return@onFailure
                    requireActivity().runOnUiThread {
                        swipeRefresh.isRefreshing = false
                        if (err is UnauthorizedException) {
                            session.signOut()
                            startActivity(Intent(requireContext(), AuthActivity::class.java))
                            requireActivity().finish()
                            return@runOnUiThread
                        }
                        errorText.text = err.message ?: "Failed to load incidents"
                        errorText.visibility = View.VISIBLE
                    }
                }
        }.start()
    }

    private fun renderList() {
        if (!isAdded) return
        listContainer.removeAllViews()
        val filtered = when (filterGroup.checkedChipId) {
            R.id.chipOpen -> allIncidents.filter { it.status != "resolved" }
            R.id.chipCritical -> allIncidents.filter { it.severity.equals("sev1", ignoreCase = true) }
            R.id.chipResolved -> allIncidents.filter { it.status == "resolved" }
            else -> allIncidents
        }
        if (filtered.isEmpty()) {
            listContainer.addView(UiHelpers.makeEmptyState(requireContext(), "No incidents match this filter."))
            return
        }

        val wsId = session.store.getWorkspaceId().orEmpty()
        filtered.forEach { inc ->
            val card = UiHelpers.makeCardWithLeftBorder(
                requireContext(),
                UiHelpers.severityBorderColor(inc.severity),
                bottomMarginDp = 10,
            )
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
            if (inc.acknowledged) {
                val ackPill = UiHelpers.makePill(requireContext(), "ACKED", R.color.shm_blue_soft, R.color.shm_blue_dark).apply {
                    layoutParams = LinearLayout.LayoutParams(
                        LinearLayout.LayoutParams.WRAP_CONTENT,
                        LinearLayout.LayoutParams.WRAP_CONTENT,
                    ).apply { marginStart = UiHelpers.dp(requireContext(), 8) }
                }
                badgeRow.addView(ackPill)
            }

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
            listContainer.addView(card)
        }
    }
}
