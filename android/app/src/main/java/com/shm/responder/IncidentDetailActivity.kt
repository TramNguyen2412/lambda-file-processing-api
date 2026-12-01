package com.shm.responder

import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.Bundle
import android.view.View
import android.widget.ImageButton
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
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
        resolveBtn.setOnClickListener { performAction("Resolved") { session.apiClient().resolveIncident(workspaceId, incidentId) } }
        postCommentBtn.setOnClickListener {
            val body = commentInput.text?.toString()?.trim().orEmpty()
            if (body.isBlank()) return@setOnClickListener
            performAction("Comment posted") {
                session.apiClient().addIncidentComment(workspaceId, incidentId, body)
                runOnUiThread { commentInput.setText("") }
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
        if (inc.createdAt.isNotBlank()) metaParts.add("Created: ${inc.createdAt.take(19).replace("T", " ")}")
        if (!inc.acknowledgedAt.isNullOrBlank()) metaParts.add("Acked: ${inc.acknowledgedAt.take(19).replace("T", " ")}")
        if (!inc.resolvedAt.isNullOrBlank()) metaParts.add("Resolved: ${inc.resolvedAt.take(19).replace("T", " ")}")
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

        timelineContainer.removeAllViews()
        detail.comments.forEach { c ->
            val card = UiHelpers.makeRoundedCard(this, bottomMarginDp = 8)
            val head = TextView(this).apply {
                text = "${c.authorName} • ${c.createdAt.take(16).replace("T", " ")}"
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
        detail.events.forEach { e ->
            val card = UiHelpers.makeRoundedCard(this, bottomMarginDp = 8)
            val head = TextView(this).apply {
                text = "${e.eventType} • ${e.createdAt.take(16).replace("T", " ")}"
                setTextColor(ContextCompat.getColor(context, R.color.shm_muted))
                textSize = 11f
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
            timelineContainer.addView(card)
        }
        if (detail.comments.isEmpty() && detail.events.isEmpty()) {
            timelineContainer.addView(UiHelpers.makeEmptyState(this, "No timeline events yet."))
        }
    }

    companion object {
        const val EXTRA_WORKSPACE_ID = "extra_workspace_id"
        const val EXTRA_INCIDENT_ID = "extra_incident_id"
    }
}
