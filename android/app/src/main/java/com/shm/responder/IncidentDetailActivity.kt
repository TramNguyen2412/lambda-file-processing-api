package com.shm.responder

import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.Bundle
import android.view.View
import android.widget.ImageButton
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import com.google.android.material.button.MaterialButton
import com.google.android.material.textfield.TextInputEditText

class IncidentDetailActivity : AppCompatActivity() {

    private lateinit var session: AppSessionManager
    private lateinit var workspaceId: String
    private lateinit var incidentId: String

    private lateinit var errorText: TextView
    private lateinit var sevBadge: TextView
    private lateinit var statusBadge: TextView
    private lateinit var titleText: TextView
    private lateinit var metaText: TextView
    private lateinit var descText: TextView
    private lateinit var actionsRow: LinearLayout
    private lateinit var ackBtn: MaterialButton
    private lateinit var resolveBtn: MaterialButton
    private lateinit var commentBox: LinearLayout
    private lateinit var commentInput: TextInputEditText
    private lateinit var postCommentBtn: MaterialButton
    private lateinit var timelineContainer: LinearLayout

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_incident_detail)
        UiHelpers.applySafeInsets(
            findViewById(R.id.detailRoot),
            topView = findViewById(R.id.detailHeaderBar),
            bottomView = findViewById(R.id.detailCommentBox),
        )
        session = AppSessionManager(this)

        workspaceId = intent.getStringExtra(EXTRA_WORKSPACE_ID) ?: session.store.getWorkspaceId().orEmpty()
        incidentId = intent.getStringExtra(EXTRA_INCIDENT_ID).orEmpty()

        errorText = findViewById(R.id.detailErrorText)
        sevBadge = findViewById(R.id.detailSeverityBadge)
        statusBadge = findViewById(R.id.detailStatusBadge)
        titleText = findViewById(R.id.detailTitleText)
        metaText = findViewById(R.id.detailMetaText)
        descText = findViewById(R.id.detailDescText)
        actionsRow = findViewById(R.id.detailActionsRow)
        ackBtn = findViewById(R.id.detailAckBtn)
        resolveBtn = findViewById(R.id.detailResolveBtn)
        commentBox = findViewById(R.id.detailCommentBox)
        commentInput = findViewById(R.id.detailCommentInput)
        postCommentBtn = findViewById(R.id.detailPostCommentBtn)
        timelineContainer = findViewById(R.id.detailTimelineContainer)

        findViewById<ImageButton>(R.id.detailBackBtn).setOnClickListener { finish() }

        ackBtn.setOnClickListener { performAction("Acknowledged") { session.apiClient().acknowledgeIncident(workspaceId, incidentId) } }
        resolveBtn.setOnClickListener {
            AlertDialog.Builder(this)
                .setTitle("Resolve Incident")
                .setMessage("Mark this incident as resolved? Resolved incidents cannot be reopened.")
                .setPositiveButton("Resolve") { _, _ ->
                    performAction("Resolved") { session.apiClient().resolveIncident(workspaceId, incidentId) }
                }
                .setNegativeButton("Cancel", null)
                .show()
        }
        postCommentBtn.setOnClickListener {
            val body = commentInput.text?.toString()?.trim().orEmpty()
            if (body.isBlank()) return@setOnClickListener
            postCommentBtn.text = "..."
            performAction("Comment posted") {
                session.apiClient().addIncidentComment(workspaceId, incidentId, body)
                runOnUiThread {
                    commentInput.setText("")
                    postCommentBtn.text = "Send"
                }
            }
        }

        if (workspaceId.isBlank() || incidentId.isBlank()) {
            errorText.text = "Missing workspace or incident ID."
            errorText.visibility = View.VISIBLE
            return
        }
        loadDetail()
    }

    private fun loadDetail() {
        errorText.visibility = View.GONE
        Thread {
            runCatching { session.apiClient().getIncidentDetail(workspaceId, incidentId) }
                .onSuccess { detail -> runOnUiThread { renderDetail(detail) } }
                .onFailure { err ->
                    runOnUiThread {
                        errorText.text = err.message ?: "Failed to load incident details"
                        errorText.visibility = View.VISIBLE
                    }
                }
        }.start()
    }

    private fun performAction(toastMsg: String, block: () -> Unit) {
        ackBtn.isEnabled = false
        resolveBtn.isEnabled = false
        postCommentBtn.isEnabled = false
        Thread {
            runCatching(block)
                .onSuccess {
                    runOnUiThread {
                        Toast.makeText(this, toastMsg, Toast.LENGTH_SHORT).show()
                        loadDetail()
                    }
                }
                .onFailure { err ->
                    runOnUiThread {
                        ackBtn.isEnabled = true
                        resolveBtn.isEnabled = true
                        postCommentBtn.isEnabled = true
                        errorText.text = err.message ?: "Action failed"
                        errorText.visibility = View.VISIBLE
                    }
                }
        }.start()
    }

    private fun applyBadgeStyle(view: TextView, text: String, bgRes: Int, fgRes: Int) {
        view.text = text
        val bg = GradientDrawable().apply {
            cornerRadius = UiHelpers.dp(this@IncidentDetailActivity, 999).toFloat()
            setColor(ContextCompat.getColor(this@IncidentDetailActivity, bgRes))
        }
        view.background = bg
        view.setTextColor(ContextCompat.getColor(this, fgRes))
    }

    private fun renderDetail(detail: IncidentDetailData) {
        val inc = detail.incident
        val (sevBg, sevFg) = UiHelpers.severityColors(inc.severity)
        applyBadgeStyle(sevBadge, inc.severity.uppercase(), sevBg, sevFg)
        val (stBg, stFg) = UiHelpers.statusColors(inc.status)
        applyBadgeStyle(statusBadge, inc.status.uppercase(), stBg, stFg)

        titleText.text = inc.title
        val metaParts = mutableListOf<String>()
        if (inc.serviceName.isNotBlank()) metaParts.add("Service: ${inc.serviceName}")
        if (inc.createdAt.isNotBlank()) metaParts.add("Created: ${UiHelpers.formatLocalDateTime(inc.createdAt)} (${UiHelpers.formatRelativeTime(inc.createdAt)})")
        if (!inc.acknowledgedAt.isNullOrBlank()) metaParts.add("Acked: ${UiHelpers.formatLocalDateTime(inc.acknowledgedAt)}")
        if (!inc.resolvedAt.isNullOrBlank()) metaParts.add("Resolved: ${UiHelpers.formatLocalDateTime(inc.resolvedAt)}")
        metaText.text = metaParts.joinToString("\n")
        descText.text = inc.description.ifBlank { "No additional description provided." }

        val canRespond = session.canRespondInWorkspace()
        val isResolved = inc.status.equals("resolved", ignoreCase = true)
        actionsRow.visibility = if (canRespond && !isResolved) View.VISIBLE else View.GONE
        ackBtn.isEnabled = !inc.acknowledged
        ackBtn.visibility = if (inc.acknowledged) View.GONE else View.VISIBLE
        resolveBtn.isEnabled = true
        commentBox.visibility = if (canRespond) View.VISIBLE else View.GONE
        postCommentBtn.isEnabled = true
        postCommentBtn.text = "Send"

        timelineContainer.removeAllViews()
        detail.comments.forEach { c ->
            val card = UiHelpers.makeRoundedCard(this, bottomMarginDp = 8)
            val head = TextView(this).apply {
                text = "💬 ${c.authorName} • ${UiHelpers.formatLocalDateTime(c.createdAt)}"
                setTextColor(ContextCompat.getColor(context, R.color.shm_blue_dark))
                textSize = 12f
                setTypeface(null, Typeface.BOLD)
            }
            val body = TextView(this).apply {
                text = c.body
                setTextColor(ContextCompat.getColor(context, R.color.shm_text))
                textSize = 14f
                setPadding(0, UiHelpers.dp(context, 4), 0, 0)
            }
            card.addView(head)
            card.addView(body)
            timelineContainer.addView(card)
        }
        detail.events.forEachIndexed { idx, e ->
            val row = LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT,
                )
            }
            val (dotColorRes, eventLabel) = formatEventMeta(e.eventType)
            val rail = LinearLayout(this).apply {
                orientation = LinearLayout.VERTICAL
                gravity = android.view.Gravity.CENTER_HORIZONTAL
                layoutParams = LinearLayout.LayoutParams(UiHelpers.dp(this@IncidentDetailActivity, 24), LinearLayout.LayoutParams.MATCH_PARENT)
            }
            val dot = View(this).apply {
                background = GradientDrawable().apply {
                    shape = GradientDrawable.OVAL
                    setColor(ContextCompat.getColor(this@IncidentDetailActivity, dotColorRes))
                }
                layoutParams = LinearLayout.LayoutParams(UiHelpers.dp(this@IncidentDetailActivity, 10), UiHelpers.dp(this@IncidentDetailActivity, 10)).apply {
                    topMargin = UiHelpers.dp(this@IncidentDetailActivity, 16)
                }
            }
            rail.addView(dot)
            if (idx < detail.events.lastIndex) {
                val line = View(this).apply {
                    setBackgroundColor(ContextCompat.getColor(this@IncidentDetailActivity, R.color.shm_border))
                    layoutParams = LinearLayout.LayoutParams(UiHelpers.dp(this@IncidentDetailActivity, 2), LinearLayout.LayoutParams.MATCH_PARENT).apply {
                        topMargin = UiHelpers.dp(this@IncidentDetailActivity, 4)
                    }
                }
                rail.addView(line)
            }
            val card = UiHelpers.makeRoundedCard(this, bottomMarginDp = 8).apply {
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                    marginStart = UiHelpers.dp(this@IncidentDetailActivity, 8)
                    bottomMargin = UiHelpers.dp(this@IncidentDetailActivity, 8)
                }
            }
            val head = TextView(this).apply {
                text = "$eventLabel • ${UiHelpers.formatLocalDateTime(e.createdAt)}"
                setTextColor(ContextCompat.getColor(context, R.color.shm_muted))
                textSize = 11.5f
                setTypeface(null, Typeface.BOLD)
            }
            val body = TextView(this).apply {
                text = e.message
                setTextColor(ContextCompat.getColor(context, R.color.shm_text))
                textSize = 13f
                setPadding(0, UiHelpers.dp(context, 4), 0, 0)
            }
            card.addView(head)
            card.addView(body)
            row.addView(rail)
            row.addView(card)
            timelineContainer.addView(row)
        }
        if (detail.comments.isEmpty() && detail.events.isEmpty()) {
            timelineContainer.addView(UiHelpers.makeEmptyState(this, "No timeline events yet."))
        }
    }

    private fun formatEventMeta(eventType: String): Pair<Int, String> {
        return when (eventType.uppercase()) {
            "CREATED" -> R.color.shm_danger to "🔥 Sự cố được tạo"
            "ACKNOWLEDGED" -> R.color.shm_blue to "👍 Đã nhận xử lý"
            "STATUS_CHANGED" -> R.color.shm_orange to "🔄 Đổi trạng thái"
            "ASSIGNED" -> R.color.shm_blue_dark to "👤 Đã phân công"
            "ESCALATED" -> R.color.shm_warn to "🚨 Đã leo thang"
            "RESOLVED" -> R.color.shm_ok to "✅ Đã giải quyết"
            "PUBLIC_UPDATE" -> R.color.shm_blue to "📢 Cập nhật công khai"
            else -> R.color.shm_muted to eventType
        }
    }

    companion object {
        const val EXTRA_WORKSPACE_ID = "extra_workspace_id"
        const val EXTRA_INCIDENT_ID = "extra_incident_id"
    }
}
