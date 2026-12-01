package com.shm.responder

import android.content.Context
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.view.Gravity
import android.widget.LinearLayout
import android.widget.TextView
import androidx.core.content.ContextCompat

object UiHelpers {
    fun dp(context: Context, value: Int): Int {
        return (value * context.resources.displayMetrics.density).toInt()
    }

    fun makeRoundedCard(context: Context, bottomMarginDp: Int = 10): LinearLayout {
        return LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            background = ContextCompat.getDrawable(context, R.drawable.bg_card_rounded)
            val p = dp(context, 14)
            setPadding(p, p, p, p)
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            ).apply {
                bottomMargin = dp(context, bottomMarginDp)
            }
        }
    }

    fun makePill(context: Context, text: String, bgColorRes: Int, textColorRes: Int): TextView {
        val drawable = GradientDrawable().apply {
            cornerRadius = dp(context, 999).toFloat()
            setColor(ContextCompat.getColor(context, bgColorRes))
        }
        return TextView(context).apply {
            this.text = text
            background = drawable
            setTextColor(ContextCompat.getColor(context, textColorRes))
            textSize = 11f
            setTypeface(null, Typeface.BOLD)
            setPadding(dp(context, 10), dp(context, 4), dp(context, 10), dp(context, 4))
        }
    }

    fun severityColors(severity: String): Pair<Int, Int> {
        return when (severity.lowercase()) {
            "sev1" -> R.color.shm_danger_soft to R.color.shm_danger_text
            "sev2" -> R.color.shm_warn_soft to R.color.shm_warn_text
            else -> R.color.shm_blue_soft to R.color.shm_blue_dark
        }
    }

    fun statusColors(status: String): Pair<Int, Int> {
        return when (status.lowercase()) {
            "resolved", "up", "active", "healthy" -> R.color.shm_ok_soft to R.color.shm_ok_text
            "investigating", "identified", "paused", "warning" -> R.color.shm_warn_soft to R.color.shm_warn_text
            "down", "failing", "critical" -> R.color.shm_danger_soft to R.color.shm_danger_text
            else -> R.color.shm_blue_soft to R.color.shm_blue_dark
        }
    }

    fun makeEmptyState(context: Context, message: String): TextView {
        return TextView(context).apply {
            text = message
            setTextColor(ContextCompat.getColor(context, R.color.shm_muted))
            textSize = 14f
            gravity = Gravity.CENTER
            val p = dp(context, 24)
            setPadding(p, p, p, p)
        }
    }
}
