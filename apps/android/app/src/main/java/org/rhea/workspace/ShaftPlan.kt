package org.rhea.workspace

import java.util.Locale

internal val shaftPixivId = Regex("[1-9][0-9]{0,19}")
private val artworkSuffix = Regex("(?:^|[ _])([1-9][0-9]{0,19})(?:[ _]p[0-9]+)?$", RegexOption.IGNORE_CASE)
private val cameraName = Regex(
    "(?:IMG|DSC|DSCF|PXL|MVIMG|SCREEN[ _-]?SHOT)[ _-][0-9]+(?:[ _.-][0-9]+)*",
    RegexOption.IGNORE_CASE,
)
private val artistSuffix = Regex(".+ \\(([1-9][0-9]{0,19})\\)")
private val extensions = setOf("jpg", "jpeg", "png", "webp", "gif", "avif", "jxl")

internal fun isShaftImage(name: String): Boolean = name.substringAfterLast('.', "").lowercase(Locale.ROOT) in extensions
internal fun artworkId(name: String): String? {
    val stem = name.substringBeforeLast('.')
    if (!isShaftImage(name) || cameraName.matches(stem)) return null
    return artworkSuffix.find(stem)?.groupValues?.get(1)
}

internal fun artistId(folder: String): String? = artistSuffix.matchEntire(folder)?.groupValues?.get(1)

internal data class PixivArtist(val id: String, val name: String) {
    fun folder(): String {
        val safe = cleanDocumentName(name.replace(Regex("[<>:\"|?*]"), "_").trim(' ', '.'))
        // One component must fit even when every character takes multiple UTF-8 bytes.
        val shortened = safe.take(70).trimEnd { Character.isHighSurrogate(it) }.trimEnd(' ', '.')
        return "${shortened.ifBlank { "Pixiv" }} ($id)"
    }
}

internal enum class ShaftDisposition { READY, NO_ID, UNAVAILABLE, PENDING, AMBIGUOUS, COLLISION }

internal data class ShaftEntry(
    val name: String,
    val folder: String?,
    val disposition: ShaftDisposition,
)

internal data class ShaftIndex(
    val folders: Map<String, List<String>>,
    val titles: Map<String, Set<String>>,
    val localArtists: Map<String, Set<String>>,
)

internal fun planShaftFiles(
    names: List<String>,
    index: ShaftIndex,
    remote: Map<String, PixivArtist>,
    unavailable: Set<String>,
): List<ShaftEntry> {
    val newFolders = remote.values.distinctBy(PixivArtist::id).associate { it.id to it.folder() }
    val rows = names.filter(::isShaftImage).map { name ->
        val work = artworkId(name)
        if (work == null) return@map ShaftEntry(name, null, ShaftDisposition.NO_ID)
        val owners = index.localArtists[work] ?: setOfNotNull(remote[work]?.id)
        if (owners.size > 1) return@map ShaftEntry(name, null, ShaftDisposition.AMBIGUOUS)
        val owner = owners.singleOrNull()
        if (owner == null) {
            val reason = if (work in unavailable) ShaftDisposition.UNAVAILABLE else ShaftDisposition.PENDING
            return@map ShaftEntry(name, null, reason)
        }
        val folders = index.folders[owner] ?: listOf(newFolders.getValue(owner))
        val folder = folders.singleOrNull() ?: return@map ShaftEntry(name, null, ShaftDisposition.AMBIGUOUS)
        val occupied = name.lowercase(Locale.ROOT) in index.titles[folder].orEmpty()
        ShaftEntry(name, folder, if (occupied) ShaftDisposition.COLLISION else ShaftDisposition.READY)
    }
    val counts = rows.filter { it.disposition == ShaftDisposition.READY }
        .groupingBy { it.folder to it.name.lowercase(Locale.ROOT) }.eachCount()
    return rows.map { row ->
        if (counts.getOrDefault(row.folder to row.name.lowercase(Locale.ROOT), 0) > 1) {
            row.copy(disposition = ShaftDisposition.COLLISION)
        } else row
    }
}
