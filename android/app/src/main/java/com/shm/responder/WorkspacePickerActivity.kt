package com.shm.responder

import android.app.AlertDialog
import android.content.Intent
import android.graphics.Typeface
import android.os.Bundle
import android.text.Editable
import android.text.TextWatcher
import android.view.View
import android.widget.EditText
import android.widget.ImageButton
import android.widget.LinearLayout
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.swiperefreshlayout.widget.SwipeRefreshLayout
import com.google.android.material.button.MaterialButton
import com.google.android.material.textfield.TextInputEditText

class WorkspacePickerActivity : AppCompatActivity() {

    private lateinit var session: AppSessionManager
    private lateinit var listContainer: LinearLayout
    private lateinit var swipeRefresh: SwipeRefreshLayout
    private lateinit var errorText: TextView
    private lateinit var searchInput: TextInputEditText
    private var allWorkspaces: List<WorkspaceItem> = emptyList()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_workspace_picker)
        session = AppSessionManager(this)

        listContainer = findViewById(R.id.wsListContainer)
        swipeRefresh = findViewById(R.id.wsSwipeRefresh)
        errorText = findViewById(R.id.wsErrorText)
        searchInput = findViewById(R.id.wsSearchInput)

        val backBtn = findViewById<ImageButton>(R.id.wsBackBtn)
        backBtn.visibility = if (session.store.getWorkspaceId().isNullOrBlank()) View.INVISIBLE else View.VISIBLE
        backBtn.setOnClickListener { finish() }

        findViewById<MaterialButton>(R.id.wsCreateBtn).setOnClickListener { showCreateDialog() }
        swipeRefresh.setOnRefreshListener { loadWorkspaces() }

        searchInput.addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) = Unit
            override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) = renderList()
            override fun afterTextChanged(s: Editable?) = Unit
        })

        loadWorkspaces()
    }

    private fun loadWorkspaces() {
        swipeRefresh.isRefreshing = true
        errorText.visibility = View.GONE
        Thread {
            runCatching { session.apiClient().listWorkspaces() }
                .onSuccess { list ->
                    runOnUiThread {
                        swipeRefresh.isRefreshing = false
                        allWorkspaces = list
                        renderList()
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
                        errorText.text = err.message ?: "Failed to load workspaces"
                        errorText.visibility = View.VISIBLE
                    }
                }
        }.start()
    }

    private fun renderList() {
        listContainer.removeAllViews()
        val q = searchInput.text?.toString()?.trim()?.lowercase().orEmpty()
        val filtered = if (q.isBlank()) allWorkspaces else allWorkspaces.filter {
            it.name.lowercase().contains(q) || it.slug.lowercase().contains(q)
        }
        if (filtered.isEmpty()) {
            listContainer.addView(UiHelpers.makeEmptyState(this, "No workspaces found. Tap '+ New' to create one."))
            return
        }

        val currentWsId = session.store.getWorkspaceId()
        filtered.forEach { ws ->
            val isSelected = ws.workspaceId == currentWsId
            val card = UiHelpers.makeRoundedCard(this, bottomMarginDp = 10)
            if (isSelected) {
                card.setBackgroundColor(ContextCompat.getColor(this, R.color.shm_navy))
            }

            val row = LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL
            }
            val textCol = LinearLayout(this).apply {
                orientation = LinearLayout.VERTICAL
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
            }
            val nameTv = TextView(this).apply {
                text = ws.name
                textSize = 16f
                setTypeface(null, Typeface.BOLD)
                setTextColor(ContextCompat.getColor(context, if (isSelected) R.color.shm_surface else R.color.shm_text))
            }
            val slugTv = TextView(this).apply {
                text = "@${ws.slug}"
                textSize = 12f
                setTextColor(ContextCompat.getColor(context, if (isSelected) R.color.shm_blue_soft else R.color.shm_muted))
            }
            textCol.addView(nameTv)
            textCol.addView(slugTv)

            val rolePill = UiHelpers.makePill(
                this,
                ws.role.uppercase(),
                if (isSelected) R.color.shm_blue else R.color.shm_blue_soft,
                if (isSelected) R.color.shm_surface else R.color.shm_blue_dark,
            )

            row.addView(textCol)
            row.addView(rolePill)
            card.addView(row)

            card.setOnClickListener {
                session.store.saveWorkspace(ws.workspaceId, ws.name, ws.role)
                session.ensureFcmRegistered()
                val intent = Intent(this, MainActivity::class.java).apply {
                    flags = Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_NEW_TASK
                }
                startActivity(intent)
                finish()
            }
            listContainer.addView(card)
        }
    }

    private fun showCreateDialog() {
        val layout = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            val p = UiHelpers.dp(context, 16)
            setPadding(p, p, p, 0)
        }
        val nameEt = EditText(this).apply { hint = "Workspace Name (e.g. Production)" }
        val slugEt = EditText(this).apply { hint = "Slug (e.g. production)" }
        layout.addView(nameEt)
        layout.addView(slugEt)

        AlertDialog.Builder(this)
            .setTitle("Create Workspace")
            .setView(layout)
            .setPositiveButton("Create") { _, _ ->
                val name = nameEt.text.toString().trim()
                val slug = slugEt.text.toString().trim().lowercase()
                if (name.length < 2 || slug.length < 3) return@setPositiveButton
                swipeRefresh.isRefreshing = true
                Thread {
                    runCatching { session.apiClient().createWorkspace(name, slug) }
                        .onSuccess { ws ->
                            runOnUiThread {
                                session.store.saveWorkspace(ws.workspaceId, ws.name, ws.role)
                                session.ensureFcmRegistered()
                                startActivity(Intent(this, MainActivity::class.java))
                                finish()
                            }
                        }
                        .onFailure { err ->
                            runOnUiThread {
                                swipeRefresh.isRefreshing = false
                                errorText.text = err.message ?: "Failed to create workspace"
                                errorText.visibility = View.VISIBLE
                            }
                        }
                }.start()
            }
            .setNegativeButton("Cancel", null)
            .show()
    }
}
