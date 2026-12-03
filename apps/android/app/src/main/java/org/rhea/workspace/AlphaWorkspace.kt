package org.rhea.workspace

import java.net.URI
import java.util.Locale

/** A deployment's UI origin. A service endpoint or an arbitrary page cannot become an app destination. */
internal class AlphaWorkspace private constructor(val origin: URI) {
    val label: String get() = origin.authority
    fun url(destination: AlphaDestination): String = origin.resolve(destination.path).toASCIIString()

    companion object {
        fun fromInput(input: String): AlphaWorkspace? = runCatching {
            val text = input.trim()
            require(text.isNotEmpty() && text.length <= 2048 && text.none { it.isWhitespace() || it == '\\' })
            val candidate = URI(if ("://" in text) text else "https://$text")
            require(candidate.scheme.equals("https", ignoreCase = true))
            require(candidate.rawUserInfo == null && candidate.host != null)
            require(candidate.port == -1 || candidate.port in 1..65535)
            require(candidate.rawQuery == null)
            val path = candidate.rawPath.orEmpty()
            require(path in setOf("", "/", "/rhea", "/rhea/") ||
                AlphaDestination.entries.any { path == it.path.substringBefore('#') ||
                    path == it.path.substringBefore('#') + "/" })
            AlphaWorkspace(URI("https", null, candidate.host.lowercase(Locale.ROOT), candidate.port,
                null, null, null))
        }.getOrNull()
    }
}

internal enum class AlphaDestination(val path: String) {
    HOME("/rhea"),
    DRIVE("/rhea/arquivos"),
    UPLOAD("/rhea#enviar"),
    DRIVE_SETTINGS("/rhea#armazenamento"),
    ASSISTANTS("/rhea#assistente"),
    CATALOG("/rhea/image-catalog"),
    IRIS("/rhea/iris"),
    MEGA("/rhea/mega"),
    TELEGRAM("/rhea/library"),
}
