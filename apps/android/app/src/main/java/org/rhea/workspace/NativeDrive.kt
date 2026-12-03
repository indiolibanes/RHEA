package org.rhea.workspace

import android.content.Context
import android.net.Uri
import android.provider.DocumentsContract
import android.provider.OpenableColumns
import java.io.IOException
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject

internal data class DriveItem(val id: String, val name: String, val mime: String, val version: String?, val size: Long?) {
    val folder get() = mime == "application/vnd.google-apps.folder"
}
internal data class DriveListing(
    val connected: Boolean,
    val account: String,
    val name: String,
    val folder: DriveItem?,
    val files: List<DriveItem>,
    val next: String,
)
internal data class DriveMove(val file: DriveItem, val destination: String)
internal data class CloudPlan(
    val account: String,
    val folder: DriveItem,
    val ready: List<DriveMove>,
    val pending: Int,
    val excluded: Int,
)
internal data class CloudWorkState(
    val origin: String = "",
    val stage: ShaftStage? = null,
    val progress: String = "",
    val plan: CloudPlan? = null,
    val notice: String = "",
)

internal class NativeDrive(context: Context, val workspace: AlphaWorkspace) {
    val access = NativeAccess(context, workspace)

    suspend fun listing(folder: String = "root", search: String = "", view: String = "", page: String = ""): DriveListing {
        val query = Uri.Builder().appendQueryParameter("list", "1").appendQueryParameter("folder", folder)
            .appendQueryParameter("search", search).appendQueryParameter("page", page)
            .appendQueryParameter("view", view).build().encodedQuery
        val data = access.request("/api/rhea/mobile-drive?$query")
        val files = data.optJSONArray("files") ?: JSONArray()
        return DriveListing(data.optBoolean("connected"), data.optString("account"), data.optString("name"),
            data.optJSONObject("folder")?.let(::item), (0 until files.length()).map { item(files.getJSONObject(it)) },
            data.optString("next"))
    }

    suspend fun move(plan: CloudPlan, items: List<DriveMove>): JSONArray {
        val payload = JSONArray()
        for (entry in items) {
            payload.put(JSONObject().put("id", entry.file.id).put("name", entry.file.name)
                .put("version", entry.file.version).put("destination", entry.destination))
        }
        return access.request("/api/rhea/mobile-drive-organize", JSONObject().put("account", plan.account)
            .put("folder", plan.folder.id).put("items", payload)).getJSONArray("changes")
    }

    private fun item(value: JSONObject) = DriveItem(value.getString("id"), value.getString("name"),
        value.getString("mimeType"), value.optString("version").takeUnless { it == "null" || it.isBlank() },
        if (value.isNull("size")) null else value.optLong("size", -1).takeIf { it >= 0 })
}

internal object CloudLibraryWork {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val pause = AtomicBoolean()
    private val mutable = MutableStateFlow(CloudWorkState())
    val state = mutable.asStateFlow()

    fun scan(context: Context, drive: NativeDrive, folder: DriveItem) {
        val app = context.applicationContext
        run(app, drive, ShaftStage.CHECKING) {
            val files = mutableListOf<DriveItem>()
            val pages = mutableSetOf<String>()
            var page = ""
            var account: String? = null
            var checked: DriveListing
            do {
                if (pause.get()) throw IOException("Leitura da pasta pausada.")
                if (!pages.add(page)) throw IOException("O Drive repetiu uma página.")
                checked = drive.listing(folder.id, page = page)
                if (!checked.connected || checked.folder?.id != folder.id) throw IOException("A pasta ou a sessão mudou.")
                if (account != null && account != checked.account) throw IOException("A conta mudou durante a leitura.")
                account = checked.account
                files += checked.files
                page = checked.next
                mutable.update { it.copy(progress = "${files.size} itens lidos") }
            } while (page.isNotEmpty())

            val images = files.filter { !it.folder && it.mime.startsWith("image/") && it.version != null }
            val byName = images.groupBy(DriveItem::name)
            val unique = byName.values.filter { it.size == 1 }.map { it.single() }
            val folders = files.filter(DriveItem::folder).mapNotNull { item ->
                artistId(item.name)?.let { it to item.name }
            }.groupBy({ it.first }, { it.second })
            val wanted = unique.mapNotNull { artworkId(it.name) }.toSet()
            val authors = withContext(Dispatchers.IO) {
                resolveShaftAuthors(app, wanted, pause::get) { done, total ->
                    mutable.update { it.copy(progress = "$done de $total obras consultadas") }
                }
            }
            val proposed = planShaftFiles(unique.map(DriveItem::name), ShaftIndex(folders, emptyMap(), emptyMap()),
                authors.authors, authors.unavailable)
            val ready = proposed.filter { it.disposition == ShaftDisposition.READY }.map { entry ->
                DriveMove(byName.getValue(entry.name).single(), requireNotNull(entry.folder))
            }
            val pending = proposed.count { it.disposition == ShaftDisposition.PENDING }
            mutable.update { it.copy(plan = CloudPlan(checked.account, folder, ready, pending,
                images.size - ready.size - pending), notice = authors.pause.orEmpty()) }
        }
    }

    fun move(context: Context, drive: NativeDrive, plan: CloudPlan) {
        run(context.applicationContext, drive, ShaftStage.MOVING, plan) {
            var moved = 0
            var skipped = 0
            val completed = mutableSetOf<String>()
            try {
                for (batch in plan.ready.chunked(5)) {
                    for (attempt in 0..3) {
                        if (pause.get()) break
                        val remaining = batch.filterNot { it.file.id in completed }
                        if (remaining.isEmpty()) break
                        val ids = remaining.mapTo(mutableSetOf()) { it.file.id }
                        val result = drive.move(plan, remaining)
                        for (index in 0 until result.length()) {
                            val row = result.getJSONObject(index)
                            val id = row.getString("id")
                            if (!ids.remove(id)) throw IOException("Resposta de movimentação inválida.")
                            when (row.getString("state")) {
                                "moved", "already_moved" -> { completed.add(id); moved++ }
                                "skipped" -> { completed.add(id); skipped++ }
                                "retry" -> Unit
                                else -> throw IOException("Resposta de movimentação inválida.")
                            }
                        }
                        mutable.update { it.copy(progress = "${moved + skipped} de ${plan.ready.size} arquivos processados") }
                        if (batch.any { it.file.id !in completed } && attempt < 3 && !pause.get()) {
                            delay(1000L shl attempt)
                        }
                    }
                    if (batch.any { it.file.id !in completed } || pause.get()) break
                }
                mutable.update { it.copy(notice = moveSummary(moved, 0, skipped, pause.get() || completed.size < plan.ready.size)) }
            } finally {
                mutable.update { it.copy(plan = plan.copy(ready = plan.ready.filterNot { row -> row.file.id in completed })) }
            }
        }
    }

    fun upload(context: Context, drive: NativeDrive, folder: DriveItem, account: String, source: Uri) {
        val app = context.applicationContext
        run(app, drive, ShaftStage.MOVING) {
            mutable.update { it.copy(progress = "Preparando envio") }
            val resolver = app.contentResolver
            val (name, size) = withContext(Dispatchers.IO) {
                resolver.query(source, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)
                    ?.use { cursor ->
                        if (cursor.moveToFirst() && !cursor.isNull(1)) cursor.getString(0) to cursor.getLong(1) else null
                    } ?: throw IOException("O provedor não informou o tamanho do arquivo.")
            }
            val mime = withContext(Dispatchers.IO) { resolver.getType(source) } ?: "application/octet-stream"
            val headers = mapOf("X-Rhea-Account" to account)
            val reservation = drive.access.request("/api/rhea/mobile-drive-reserve",
                JSONObject().put("parent", folder.id).put("name", name).put("size", size).put("mimeType", mime), headers)
                .getString("reservation")
            val start = drive.access.request("/api/rhea/mobile-drive-start", JSONObject(),
                headers + ("X-Rhea-Reservation" to reservation))
            if (start.has("file")) {
                mutable.update { it.copy(notice = "Arquivo confirmado no Google Drive.") }
                return@run
            }
            val ticket = start.getString("ticket")
            val chunk = start.getInt("chunkSize")
            if (chunk !in 262_144..8_388_608 || chunk % 262_144 != 0) throw IOException("Tamanho de trecho inválido.")
            var offset = 0L
            var confirmed = false
            withContext(Dispatchers.IO) {
                val input = resolver.openInputStream(source) ?: throw IOException("Não foi possível ler o arquivo selecionado.")
                input.use { file ->
                    while (offset < size && !pause.get()) {
                        val count = minOf(chunk.toLong(), size - offset).toInt()
                        val bytes = ByteArray(count)
                        var filled = 0
                        while (filled < count) {
                            val read = file.read(bytes, filled, count - filled)
                            if (read <= 0) throw IOException("O arquivo mudou durante a leitura.")
                            filled += read
                        }
                        val end = offset + count
                        val result = drive.access.uploadChunk("/api/rhea/mobile-drive-chunk", bytes, headers + mapOf(
                            "X-Rhea-Upload" to ticket, "Content-Range" to "bytes $offset-${end - 1}/$size"))
                        if (result.has("file")) {
                            if (end != size) throw IOException("O Drive confirmou um tamanho inesperado.")
                            confirmed = true
                        } else if (result.optLong("offset", -1) != end) {
                            throw IOException("O Drive retornou um progresso inesperado.")
                        }
                        offset = end
                        mutable.update { it.copy(progress = "Enviando · ${100 * offset / size}%") }
                    }
                }
            }
            mutable.update { it.copy(notice = if (confirmed) "Arquivo confirmado no Google Drive."
                else "O envio terminou antes da confirmação do arquivo.") }
        }
    }

    fun download(context: Context, drive: NativeDrive, file: DriveItem, account: String, destination: Uri) {
        val app = context.applicationContext
        run(app, drive, ShaftStage.MOVING) {
            try {
                val query = Uri.Builder().appendQueryParameter("id", file.id).build().encodedQuery
                drive.access.download("/api/rhea/mobile-drive-download?$query", account) { input ->
                    val output = app.contentResolver.openOutputStream(destination, "wt")
                        ?: throw IOException("O local escolhido não está disponível.")
                    output.use {
                        val buffer = ByteArray(64 * 1024)
                        var total = 0L
                        var previous = -1L
                        while (!pause.get()) {
                            val count = input.read(buffer)
                            if (count < 0) break
                            output.write(buffer, 0, count)
                            total += count
                            val percent = file.size?.takeIf { it > 0 }?.let { 100 * total / it } ?: 0
                            if (percent != previous) {
                                mutable.update { state -> state.copy(progress = "Baixando · $percent%") }
                                previous = percent
                            }
                        }
                        if (pause.get()) throw IOException("Download interrompido.")
                        if (file.size != null && file.size != total) throw IOException("O tamanho do download não confere.")
                    }
                }
            } catch (error: Exception) {
                withContext(kotlinx.coroutines.NonCancellable + Dispatchers.IO) {
                    runCatching { DocumentsContract.deleteDocument(app.contentResolver, destination) }
                }
                throw error
            }
            mutable.update { it.copy(notice = "Arquivo salvo no local escolhido.") }
        }
    }

    private fun run(context: Context, drive: NativeDrive, stage: ShaftStage, plan: CloudPlan? = null,
        execute: suspend () -> Unit) {
        if (mutable.value.stage != null) return
        val origin = drive.workspace.origin.toASCIIString()
        val operation = LibraryWork.start(context, "Organizar biblioteca · Drive", NativeDriveActivity::class.java) {
            pause.set(true)
        }
        if (operation == null) {
            mutable.value = CloudWorkState(origin, plan = plan, notice = "Aguarde a operação em andamento ou volte ao app.")
            return
        }
        pause.set(false)
        mutable.value = CloudWorkState(origin, stage, plan = plan)
        scope.launch {
            try {
                execute()
            } catch (error: CancellationException) {
                throw error
            } catch (error: IOException) {
                mutable.update { it.copy(notice = error.message ?: "A operação foi interrompida.") }
            } catch (_: Exception) {
                mutable.update { it.copy(notice = "Não foi possível concluir a operação.") }
            } finally {
                mutable.update { it.copy(stage = null) }
                LibraryWork.finish(operation)
            }
        }
    }

    fun pause() { pause.set(true) }
}
