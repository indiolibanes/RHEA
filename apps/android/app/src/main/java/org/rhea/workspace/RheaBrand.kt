package org.rhea.workspace

import android.animation.ValueAnimator
import android.content.Context
import android.view.View
import android.widget.FrameLayout
import android.widget.ImageView

/** Frames rendered from the canonical smiling SVGs in docs/brand. */
internal class RheaBrand(context: Context) : FrameLayout(context) {
    private val lights = ImageView(context).apply { setImageResource(R.drawable.rhea_original) }
    private var pulse: ValueAnimator? = null

    init {
        importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
        addView(ImageView(context).apply { setImageResource(R.drawable.rhea_original_dim) }, LayoutParams(-1, -1))
        addView(lights, LayoutParams(-1, -1))
    }

    override fun onWindowVisibilityChanged(visibility: Int) {
        super.onWindowVisibilityChanged(visibility)
        if (visibility == View.VISIBLE && isAttachedToWindow) startPulse() else stopPulse()
    }

    override fun onAttachedToWindow() {
        super.onAttachedToWindow()
        if (windowVisibility == View.VISIBLE) startPulse()
    }

    private fun startPulse() {
        if (pulse != null || !ValueAnimator.areAnimatorsEnabled()) return
        pulse = ValueAnimator.ofFloat(1f, 0f).apply {
            duration = 2300
            repeatMode = ValueAnimator.REVERSE
            repeatCount = ValueAnimator.INFINITE
            addUpdateListener { lights.alpha = it.animatedValue as Float }
            start()
        }
    }

    private fun stopPulse() {
        pulse?.cancel()
        pulse = null
        lights.alpha = 1f
    }

    override fun onDetachedFromWindow() {
        stopPulse()
        super.onDetachedFromWindow()
    }
}
