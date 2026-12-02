package com.shm.responder

import android.content.Intent
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.Bundle
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.LinearLayout
import android.widget.TextView
import androidx.core.content.ContextCompat
import androidx.fragment.app.Fragment
import androidx.swiperefreshlayout.widget.SwipeRefreshLayout

class NotificationsFragment : Fragment() {

    private lateinit var session: AppSessionManager
    private lateinit var swipeRefresh: SwipeRefreshLayout
    private lateinit var listContainer: LinearLayout
    private lateinit var unreadBadge: TextView
    private lateinit var errorText: TextView

    override fun onCreateView(inflater: LayoutInflater, container: ViewGroup?, savedInstanceState: Bundle?): View {
        return inflater.inflate(R.layout.fragment_notifications, container, false)
    }

    override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
        super.onViewCreated(view, savedInstanceState)
        session = AppSessionManager(requireContext())
        swipeRefresh = view.findViewById(R.id.notifSwipeRefresh)
        listContainer = view.findViewById(R.id.notifListContainer)
        unreadBadge = view.findViewById(R.id.notifUnreadBadge)
        errorText = view.findViewById(R.id.notifErrorText)

        swipeRefresh.setOnRefreshListener { loadNotifications() }
        loadNotifications()
    }

    private fun loadNotifications() {
        swipeRefresh.isRefreshing = true
        errorText.visibility = View.GONE
        Thread {
            runCatching { session.apiClient().listNotifications() }
                .onSuccess { list ->
                    if (!isAdded) return@onSuccess
                    requireActivity().runOnUiThread {
                        swipeRefresh.isRefreshing = false
                        val newestUnread = list.firstOrNull { it.readAt == null }
                        if (newestUnread != null) {
                            (activity as? MainActivity)?.maybeShowInAppBanner(newestUnread)
                        }
                        renderList(list)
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
                        errorText.text = err.message ?: "Failed to load notifications"
                        errorText.visibility = View.VISIBLE
                    }
                }
        }.start()
    }

    private fun renderList(list: List<NotificationItem>) {
        listContainer.removeAllViews()
        val unreadCount = list.count { it.readAt == null }
        unreadBadge.text = "$unreadCount unread"

        if (list.isEmpty()) {
            listContainer.addView(UiHelpers.makeEmptyState(requireContext(), "No notifications yet."))
            return
        }

        val todayItems = list.filter { UiHelpers.isToday(it.createdAt) }
        val earlierItems = list.filter { !UiHelpers.isToday(it.createdAt) }

        if (todayItems.isNotEmpty()) {
            listContainer.addView(makeGroupHeader("Hôm nay"))
            todayItems.forEach { listContainer.addView(makeNotifCard(it)) }
        }
        if (earlierItems.isNotEmpty()) {
            listContainer.addView(makeGroupHeader("Trước đó"))
            earlierItems.forEach { listContainer.addView(makeNotifCard(it)) }
        }
    }

    private fun makeGroupHeader(label: String): TextView {
        return TextView(requireContext()).apply {
            text = label
            setTextColor(ContextCompat.getColor(context, R.color.shm_muted))
            textSize = 12f
            setTypeface(null, Typeface.BOLD)
            setPadding(0, UiHelpers.dp(context, 6), 0, UiHelpers.dp(context, 8))
        }
    }

    private fun notifBadgeSpec(type: String, title: String): Triple<String, Int, Int> {
        return when (type.uppercase()) {
            "INCIDENT_RESOLVED" -> Triple("RESOLVED", R.color.shm_ok_soft, R.color.shm_ok_text)
            "INCIDENT_ESCALATED" -> Triple("ESCALATED", R.color.shm_danger_soft, R.color.shm_danger_text)
            "INCIDENT_CREATED" -> Triple("INCIDENT", R.color.shm_danger_soft, R.color.shm_danger_text)
            "INCIDENT_ASSIGNED" -> Triple("ASSIGNED", R.color.shm_orange_soft, R.color.shm_orange_text)
            "INCIDENT_MENTIONED" -> Triple("MENTION", R.color.shm_orange_soft, R.color.shm_orange_text)
            "MONITOR_STATUS_CHANGED" -> {
                val isUp = title.contains("up", ignoreCase = true)
                if (isUp) Triple("MONITOR", R.color.shm_ok_soft, R.color.shm_ok_text)
                else Triple("MONITOR", R.color.shm_warn_soft, R.color.shm_warn_text)
            }
            "REPORT_GENERATED" -> Triple("REPORT", R.color.shm_blue_soft, R.color.shm_blue_dark)
            else -> Triple("INFO", R.color.shm_blue_soft, R.color.shm_blue_dark)
        }
    }

    private fun makeNotifCard(n: NotificationItem): LinearLayout {
        val isUnread = n.readAt == null
        val card = UiHelpers.makeRoundedCard(requireContext(), bottomMarginDp = 10)
        if (isUnread) {
            card.background = GradientDrawable().apply {
                cornerRadius = UiHelpers.dp(requireContext(), 14).toFloat()
                setColor(ContextCompat.getColor(requireContext(), R.color.shm_blue_soft))
                setStroke(UiHelpers.dp(requireContext(), 1), ContextCompat.getColor(requireContext(), R.color.shm_blue))
            }
        }

        val topRow = LinearLayout(requireContext()).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = android.view.Gravity.CENTER_VERTICAL
        }
        if (isUnread) {
            val dot = View(requireContext()).apply {
                background = GradientDrawable().apply {
                    shape = GradientDrawable.OVAL
                    setColor(ContextCompat.getColor(requireContext(), R.color.shm_ok))
                }
                layoutParams = LinearLayout.LayoutParams(UiHelpers.dp(requireContext(), 8), UiHelpers.dp(requireContext(), 8)).apply {
                    marginEnd = UiHelpers.dp(requireContext(), 6)
                }
            }
            topRow.addView(dot)
        }
        val (tagLabel, tagBg, tagFg) = notifBadgeSpec(n.type, n.title)
        val tagPill = UiHelpers.makePill(requireContext(), tagLabel, tagBg, tagFg).apply {
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            ).apply { marginEnd = UiHelpers.dp(requireContext(), 8) }
        }
        topRow.addView(tagPill)
        val titleTv = TextView(requireContext()).apply {
            text = n.title
            setTextColor(ContextCompat.getColor(context, R.color.shm_text))
            textSize = 14f
            setTypeface(null, if (isUnread) Typeface.BOLD else Typeface.NORMAL)
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }
        val timeTv = TextView(requireContext()).apply {
            text = UiHelpers.formatRelativeTime(n.createdAt)
            setTextColor(ContextCompat.getColor(context, R.color.shm_muted))
            textSize = 11f
        }
        topRow.addView(titleTv)
        topRow.addView(timeTv)

        val bodyTv = TextView(requireContext()).apply {
            text = n.body
            setTextColor(ContextCompat.getColor(context, R.color.shm_text))
            textSize = 13f
            setPadding(0, UiHelpers.dp(context, 4), 0, 0)
        }
        card.addView(topRow)
        card.addView(bodyTv)

        card.setOnClickListener {
            if (isUnread) {
                Thread { runCatching { session.apiClient().markNotificationRead(n.notificationId) } }.start()
            }
            val wsId = n.workspaceId.ifBlank { session.store.getWorkspaceId().orEmpty() }
            if (!n.incidentId.isNullOrBlank() && wsId.isNotBlank()) {
                startActivity(
                    Intent(requireContext(), IncidentDetailActivity::class.java).apply {
                        putExtra(IncidentDetailActivity.EXTRA_WORKSPACE_ID, wsId)
                        putExtra(IncidentDetailActivity.EXTRA_INCIDENT_ID, n.incidentId)
                    },
                )
            } else if (n.type.equals("MONITOR_STATUS_CHANGED", ignoreCase = true)) {
                startActivity(Intent(requireContext(), MonitorsActivity::class.java))
            } else {
                loadNotifications()
            }
        }
        return card
    }
}
