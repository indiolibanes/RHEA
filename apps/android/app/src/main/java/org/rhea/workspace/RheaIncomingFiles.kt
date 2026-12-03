package org.rhea.workspace

import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Parcelable

internal fun sharedUris(intent: Intent?): List<Uri> {
    val action = intent?.action
    if (intent == null || (action != Intent.ACTION_SEND && action != Intent.ACTION_SEND_MULTIPLE)) return emptyList()
    return runCatching {
        buildList {
            intent.clipData?.let { clip -> (0 until clip.itemCount).mapNotNullTo(this) { clip.getItemAt(it).uri } }
            if (action == Intent.ACTION_SEND_MULTIPLE) addAll(sharedStreams(intent))
            else sharedStream(intent)?.let(::add)
        }.filter { it.scheme == "content" }.distinct()
    }.getOrDefault(emptyList())
}

@Suppress("DEPRECATION")
private fun sharedStream(intent: Intent): Uri? = if (Build.VERSION.SDK_INT >= 34) {
    intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
} else {
    intent.getParcelableExtra<Parcelable>(Intent.EXTRA_STREAM) as? Uri
}

@Suppress("DEPRECATION")
private fun sharedStreams(intent: Intent): List<Uri> = if (Build.VERSION.SDK_INT >= 34) {
    intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri::class.java).orEmpty()
} else {
    intent.getParcelableArrayListExtra<Parcelable>(Intent.EXTRA_STREAM).orEmpty().filterIsInstance<Uri>()
}
