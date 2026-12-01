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

        list.forEach { n ->
            val isUnread = n.readAt == null
            val card = UiHelpers.makeRoundedCard(requireContext(), bottomMarginDp = 10)
            if (isUnread) {
                card.setBackgroundColor(ContextCompat.getColor(requireContext(), R.color.shm_blue_soft))
            }

            val topRow = LinearLayout(requireContext()).apply { orientation = LinearLayout.HORIZONTAL }
            val titleTv = TextView(requireContext()).apply {
                text = n.title
                setTextColor(ContextCompat.getColor(context, R.color.shm_text))
                textSize = 14f
                setTypeface(null, Typeface.BOLD)
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
            }
            val timeTv = TextView(requireContext()).apply {
                text = n.createdAt.take(16).replace("T", " ")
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
                    Thread {
                        runCatching { session.apiClient().markNotificationRead(n.notificationId) }
                    }.start()
                }
                val wsId = n.workspaceId.ifBlank { session.store.getWorkspaceId().orEmpty() }
                if (!n.incidentId.isNullOrBlank() && wsId.isNotBlank()) {
                    startActivity(
                        Intent(requireContext(), IncidentDetailActivity::class.java).apply {
                            putExtra(IncidentDetailActivity.EXTRA_WORKSPACE_ID, wsId)
                            putExtra(IncidentDetailActivity.EXTRA_INCIDENT_ID, n.incidentId)
                        },
                    )
                } else {
                    loadNotifications()
                }
            }
            listContainer.addView(card)
        }
    }
}
