package org.rhea.workspace

import java.text.NumberFormat
import java.util.Locale

private val ptBr = Locale.forLanguageTag("pt-BR")

internal fun counted(count: Int, one: String, many: String): String =
    "${NumberFormat.getIntegerInstance(ptBr).format(count)} ${if (count == 1) one else many}"

internal fun images(count: Int): String = counted(count, "imagem", "imagens")

/** Ready files grouped by destination folder, so the move can be inspected before it runs. */
internal fun previewFolders(entries: List<ShaftEntry>): List<Pair<String, List<String>>> =
    entries.filter { it.disposition == ShaftDisposition.READY }
        .groupBy({ requireNotNull(it.folder) }, ShaftEntry::name)
        .toList()
        .sortedBy { it.first.lowercase(ptBr) }

internal fun moveSummary(moved: Int, conflicts: Int, failed: Int, paused: Boolean): String = buildString {
    if (paused) append("Movimentação pausada. ")
    append(counted(moved, "imagem movida.", "imagens movidas."))
    if (conflicts > 0) append(" ").append(counted(conflicts, "conflito ignorado.", "conflitos ignorados."))
    if (failed > 0) append(" O Android não moveu ").append(images(failed)).append(".")
    if (paused) append(" Verifique a pasta para retomar.")
}
