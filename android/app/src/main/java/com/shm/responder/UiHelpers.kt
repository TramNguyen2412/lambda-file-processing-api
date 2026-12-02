package com.shm.responder

import android.content.Context
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.LayerDrawable
import android.view.Gravity
import android.view.View
import android.widget.LinearLayout
import android.widget.TextView
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import java.time.Duration
import java.time.Instant
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.OffsetDateTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter

object UiHelpers {
    private val localDateTimeFmt = DateTimeFormatter.ofPattern("dd/MM HH:mm")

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

    fun makeCardWithLeftBorder(context: Context, borderColorRes: Int, bottomMarginDp: Int = 10): LinearLayout {
        val radius = dp(context, 14).toFloat()
        val borderWidth = dp(context, 4)
        val accentLayer = GradientDrawable().apply {
            cornerRadius = radius
            setColor(ContextCompat.getColor(context, borderColorRes))
        }
        val surfaceLayer = GradientDrawable().apply {
            cornerRadius = radius
            setColor(ContextCompat.getColor(context, R.color.shm_surface))
            setStroke(dp(context, 1), ContextCompat.getColor(context, R.color.shm_border))
        }
        val layered = LayerDrawable(arrayOf(accentLayer, surfaceLayer)).apply {
            setLayerInset(1, borderWidth, 0, 0, 0)
        }
        return LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            background = layered
            val p = dp(context, 14)
            setPadding(p + borderWidth, p, p, p)
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            ).apply {
                bottomMargin = dp(context, bottomMarginDp)
            }
        }
    }

    fun makeSkeletonCard(context: Context): LinearLayout {
        val card = makeRoundedCard(context, bottomMarginDp = 10)
        val line1 = View(context).apply {
            background = GradientDrawable().apply {
                cornerRadius = dp(context, 6).toFloat()
                setColor(ContextCompat.getColor(context, R.color.shm_skeleton))
            }
            layoutParams = LinearLayout.LayoutParams(dp(context, 140), dp(context, 14)).apply {
                bottomMargin = dp(context, 10)
            }
        }
        val line2 = View(context).apply {
            background = GradientDrawable().apply {
                cornerRadius = dp(context, 6).toFloat()
                setColor(ContextCompat.getColor(context, R.color.shm_skeleton))
            }
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(context, 16)).apply {
                bottomMargin = dp(context, 8)
            }
        }
        val line3 = View(context).apply {
            background = GradientDrawable().apply {
                cornerRadius = dp(context, 6).toFloat()
                setColor(ContextCompat.getColor(context, R.color.shm_skeleton))
            }
            layoutParams = LinearLayout.LayoutParams(dp(context, 190), dp(context, 12))
        }
        card.addView(line1)
        card.addView(line2)
        card.addView(line3)
        return card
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
            "sev1" -> R.color.shm_sev1_bg to R.color.shm_sev1_fg
            "sev2" -> R.color.shm_sev2_bg to R.color.shm_sev2_fg
            "sev3" -> R.color.shm_sev3_bg to R.color.shm_sev3_fg
            else -> R.color.shm_sev4_bg to R.color.shm_sev4_fg
        }
    }

    fun severityBorderColor(severity: String): Int {
        return when (severity.lowercase()) {
            "sev1" -> R.color.shm_sev1_border
            "sev2" -> R.color.shm_sev2_border
            "sev3" -> R.color.shm_sev3_border
            else -> R.color.shm_sev4_border
        }
    }

    fun statusColors(status: String): Pair<Int, Int> {
        return when (status.lowercase()) {
            "resolved", "up", "active", "healthy" -> R.color.shm_ok_soft to R.color.shm_ok_text
            "investigating", "down", "failing", "critical" -> R.color.shm_danger_soft to R.color.shm_danger_text
            "identified", "paused", "warning" -> R.color.shm_orange_soft to R.color.shm_orange_text
            "monitoring" -> R.color.shm_blue_soft to R.color.shm_blue_dark
            else -> R.color.shm_sev4_bg to R.color.shm_sev4_fg
        }
    }

    fun parseInstant(iso: String?): Instant? {
        if (iso.isNullOrBlank()) return null
        return runCatching { Instant.parse(iso) }.getOrNull()
            ?: runCatching { OffsetDateTime.parse(iso).toInstant() }.getOrNull()
            ?: runCatching {
                LocalDateTime.parse(iso.take(19)).atZone(ZoneId.of("UTC")).toInstant()
            }.getOrNull()
    }

    fun formatLocalDateTime(iso: String?): String {
        val instant = parseInstant(iso) ?: return "—"
        return instant.atZone(ZoneId.systemDefault()).format(localDateTimeFmt)
    }

    fun formatRelativeTime(iso: String?): String {
        val instant = parseInstant(iso) ?: return "—"
        val mins = Duration.between(instant, Instant.now()).toMinutes()
        if (mins < 1) return "Vừa xong"
        if (mins < 60) return "$mins phút trước"
        val hours = mins / 60
        if (hours < 24) return "$hours giờ trước"
        val days = hours / 24
        if (days < 7) return "$days ngày trước"
        return formatLocalDateTime(iso)
    }

    fun isToday(iso: String?): Boolean {
        val instant = parseInstant(iso) ?: return false
        val zone = ZoneId.systemDefault()
        return instant.atZone(zone).toLocalDate() == LocalDate.now(zone)
    }

    fun applySafeInsets(root: View, topView: View? = null, bottomView: View? = null) {
        val topPad = topView?.paddingTop ?: 0
        val bottomPad = bottomView?.paddingBottom ?: 0
        ViewCompat.setOnApplyWindowInsetsListener(root) { _, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars())
            topView?.setPadding(topView.paddingLeft, topPad + bars.top, topView.paddingRight, topView.paddingBottom)
            bottomView?.setPadding(bottomView.paddingLeft, bottomView.paddingTop, bottomView.paddingRight, bottomPad + bars.bottom)
            insets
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
