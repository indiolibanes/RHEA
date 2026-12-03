package org.rhea.workspace

import android.app.Activity
import android.content.Context
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.os.Build
import android.content.res.ColorStateList
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.WindowInsets
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView

internal object AlphaPalette {
    val background = Color.rgb(14, 23, 32)
    val card = Color.rgb(25, 39, 49)
    val rule = Color.rgb(49, 70, 81)
    val text = Color.rgb(244, 248, 244)
    val muted = Color.rgb(185, 204, 207)
    val mint = Color.rgb(164, 231, 201)
    val onMint = Color.rgb(13, 43, 36)
}

/** Corner radii shared by every alpha screen. */
internal object AlphaShape {
    const val SURFACE = 16
    const val CONTROL = 12
    const val TAG = 6
}

internal fun Context.alphaDp(value: Int): Int = (value * resources.displayMetrics.density + 0.5f).toInt()

internal fun Context.alphaBackground(color: Int, radius: Int, stroke: Int? = null) = GradientDrawable().apply {
    setColor(color)
    cornerRadius = alphaDp(radius).toFloat()
    if (stroke != null) setStroke(alphaDp(1), stroke)
}

internal fun Context.alphaRipple(
    color: Int,
    radius: Int,
    stroke: Int? = null,
    ripple: Int = Color.argb(44, 255, 255, 255),
) = RippleDrawable(ColorStateList.valueOf(ripple), alphaBackground(color, radius, stroke), null)

internal fun Activity.alphaRoot(): LinearLayout {
    val content = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL
        setPadding(alphaDp(20), alphaDp(19), alphaDp(20), alphaDp(24))
    }
    val scroll = ScrollView(this).apply {
        // An id lets Android restore the scroll position after the screen is recreated.
        id = R.id.alpha_scroll
        isFillViewport = true
        setBackgroundColor(AlphaPalette.background)
        addView(content)
    }
    if (Build.VERSION.SDK_INT >= 30) {
        scroll.setOnApplyWindowInsetsListener { view, insets ->
            val bars = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout())
            view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            insets
        }
    }
    setContentView(scroll)
    return content
}

internal fun Context.alphaText(value: String, size: Int, color: Int = AlphaPalette.text, weight: Boolean = false) =
    TextView(this).apply {
        text = value
        setTextSize(TypedValue.COMPLEX_UNIT_SP, size.toFloat())
        setTextColor(color)
        typeface = resources.getFont(if (weight) R.font.atkinson_bold else R.font.atkinson_regular)
    }

internal fun Context.alphaTitle(value: String): TextView = alphaText(value, 36).apply {
    typeface = resources.getFont(R.font.source_serif_display)
    letterSpacing = -0.025f
    alphaHeading()
}

internal fun LinearLayout.alphaAdd(view: View, top: Int = 0, width: Int = -1) {
    addView(view, LinearLayout.LayoutParams(width, -2).apply { topMargin = context.alphaDp(top) })
}

internal fun Context.alphaButton(value: String, primary: Boolean = false, action: () -> Unit): TextView =
    alphaText(value, 15, if (primary) AlphaPalette.onMint else AlphaPalette.mint, weight = true).apply {
        gravity = Gravity.CENTER
        minimumHeight = alphaDp(48)
        setPadding(alphaDp(16), alphaDp(10), alphaDp(16), alphaDp(10))
        // A white ripple is nearly invisible on mint, so the filled button darkens when pressed.
        background = if (primary) alphaRipple(AlphaPalette.mint, AlphaShape.CONTROL, ripple = Color.argb(44, 0, 0, 0))
            else alphaRipple(AlphaPalette.card, AlphaShape.CONTROL, AlphaPalette.rule)
        isFocusable = true
        setOnClickListener { action() }
        accessibilityDelegate = alphaButtonAccessibility
    }

internal fun Activity.alphaBack(body: LinearLayout, action: () -> Unit = { finish() }) {
    val back = alphaButton("‹ Voltar", action = action).apply { contentDescription = "Voltar" }
    body.alphaAdd(back, width = -2)
}

internal fun View.alphaEnabled(enabled: Boolean) {
    isEnabled = enabled
    alpha = if (enabled) 1f else .5f
}

internal val alphaButtonAccessibility = object : View.AccessibilityDelegate() {
    override fun onInitializeAccessibilityNodeInfo(host: View, info: android.view.accessibility.AccessibilityNodeInfo) {
        super.onInitializeAccessibilityNodeInfo(host, info)
        info.className = "android.widget.Button"
    }
}

internal fun View.alphaHeading() {
    if (Build.VERSION.SDK_INT >= 28) isAccessibilityHeading = true
}
