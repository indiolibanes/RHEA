package org.rhea.workspace

import android.app.Activity
import android.app.AlertDialog
import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.provider.DocumentsContract
import android.provider.OpenableColumns
import android.widget.LinearLayout
import android.widget.Toast
import java.io.IOException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject

class AlphaFilesActivity : Activity() {
    private data class FileLink(val uri: Uri, val name: String)

    private val read = Intent.FLAG_GRANT_READ_URI_PERMISSION
    private val prefs by lazy { getSharedPreferences("alpha-files", Context.MODE_PRIVATE) }
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private lateinit var list: LinearLayout
    private var links = emptyList<FileLink>()
    private var received = emptyList<FileLink>()
    private var pendingCopy: Uri? = null
    private var copying = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        links = readLinks()
        pendingCopy = savedInstanceState?.getString("copy-source")?.let(Uri::parse)
        val body = alphaRoot()
        alphaBack(body)
        body.alphaAdd(alphaTitle("Arquivos locais"), 16)
        body.alphaAdd(alphaText("Abra ou compartilhe arquivos com o seletor do Android. Os atalhos apontam para os arquivos originais.",
            15, AlphaPalette.muted), 7)
        body.alphaAdd(alphaButton("Selecionar arquivos", primary = true, action = ::pick), 16)
        list = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        body.alphaAdd(list, 16)
        render()
        receive(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        receive(intent)
    }

    override fun onSaveInstanceState(outState: Bundle) {
        outState.putString("copy-source", pendingCopy?.toString())
        super.onSaveInstanceState(outState)
    }

    private fun receive(intent: Intent?) {
        if (intent?.action != Intent.ACTION_SEND && intent?.action != Intent.ACTION_SEND_MULTIPLE) return
        val shared = if (intent.flags and read != 0) sharedUris(intent) else emptyList()
        if (shared.isEmpty()) message("Nenhum arquivo foi compartilhado com a RHEA.")
        else loadFiles(shared, rememberSelection = false)
    }

    @Suppress("DEPRECATION")
    private fun pick() {
        val picker = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = "*/*"
            putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
            addFlags(read or Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION)
        }
        try {
            startActivityForResult(picker, 103)
        } catch (_: ActivityNotFoundException) {
            message("O seletor de arquivos do Android está indisponível.")
        }
    }

    @Deprecated("Receives the result of the Android document picker.")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode == 104) {
            val source = pendingCopy
            pendingCopy = null
            if (resultCode == RESULT_OK && source != null) data?.data?.let { copy(source, it) }
            return
        }
        if (requestCode != 103 || resultCode != RESULT_OK || data == null) return
        val selected = buildList {
            data.data?.let(::add)
            data.clipData?.let { clip -> for (index in 0 until clip.itemCount) add(clip.getItemAt(index).uri) }
        }.filter { it.scheme == "content" }.distinct()
        loadFiles(selected, rememberSelection = true)
    }

    private fun loadFiles(selected: List<Uri>, rememberSelection: Boolean) {
        if (selected.isEmpty()) return
        scope.launch {
            val newLinks = withContext(Dispatchers.IO) {
                selected.map { uri ->
                    ensureActive()
                    val name = runCatching {
                        contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)
                            ?.use { cursor -> if (cursor.moveToFirst()) cursor.getString(0) else null }
                    }.getOrNull().orEmpty().ifBlank { "Arquivo selecionado" }
                    val saved = rememberSelection &&
                        runCatching { contentResolver.takePersistableUriPermission(uri, read) }.isSuccess
                    FileLink(uri, name) to saved
                }
            }
            val retained = newLinks.filter { it.second }.map { it.first }
            val temporary = newLinks.filterNot { it.second }.map { it.first }
            received = (temporary + received).distinctBy { it.uri }
            if (retained.isNotEmpty()) persist((retained + links).distinctBy { it.uri }) else render()
            if (newLinks.size == 1) showActions(newLinks.single().first)
        }
    }

    private fun readLinks(): List<FileLink> = runCatching {
        val values = JSONArray(prefs.getString("links", "[]"))
        (0 until values.length()).mapNotNull { index ->
            val entry = values.optJSONObject(index) ?: return@mapNotNull null
            val uri = Uri.parse(entry.optString("uri"))
            if (uri.scheme != "content") null else FileLink(uri, entry.optString("name", "Arquivo"))
        }
    }.getOrDefault(emptyList())

    private fun persist(updated: List<FileLink>) {
        links = updated
        val entries = JSONArray()
        for (link in links) entries.put(JSONObject().put("uri", link.uri.toString()).put("name", link.name))
        prefs.edit().putString("links", entries.toString()).apply()
        render()
    }

    private fun render() {
        list.removeAllViews()
        val unsaved = received.filterNot { file -> links.any { it.uri == file.uri } }
        if (unsaved.isNotEmpty()) {
            list.alphaAdd(alphaText("Arquivos desta sessão", 18, weight = true).apply { alphaHeading() })
            list.alphaAdd(alphaText("Salve uma cópia se quiser guardá-los em outra pasta.", 14, AlphaPalette.muted), 4)
            for (file in unsaved) list.alphaAdd(alphaButton(file.name) { showActions(file) }, 8)
        }
        if (links.isNotEmpty()) list.alphaAdd(alphaText("Atalhos", 18, weight = true).apply { alphaHeading() }, 12)
        else if (unsaved.isEmpty()) list.alphaAdd(alphaText("Os atalhos dos arquivos selecionados aparecem aqui.", 14, AlphaPalette.muted))
        for (link in links) list.alphaAdd(alphaButton(link.name) { showActions(link) }, 8)
    }

    private fun showActions(file: FileLink) {
        val remembered = links.any { it.uri == file.uri }
        val options = mutableListOf("Abrir com…", "Salvar uma cópia…", "Compartilhar")
        if (remembered) options.add("Remover atalho")
        AlertDialog.Builder(this).setTitle(file.name).setItems(options.toTypedArray()) { _, which ->
            when (which) {
                0 -> handoff(file, false)
                1 -> chooseCopyDestination(file)
                2 -> handoff(file, true)
                3 -> {
                    runCatching { contentResolver.releasePersistableUriPermission(file.uri, read) }
                    received = received.filterNot { it.uri == file.uri }
                    persist(links.filterNot { it.uri == file.uri })
                }
            }
        }.setNegativeButton("Fechar", null).show()
    }

    @Suppress("DEPRECATION")
    private fun chooseCopyDestination(file: FileLink) {
        if (pendingCopy != null || copying) return
        val picker = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = runCatching { contentResolver.getType(file.uri) }.getOrNull() ?: "application/octet-stream"
            putExtra(Intent.EXTRA_TITLE, cleanDocumentName(file.name))
        }
        try {
            pendingCopy = file.uri
            startActivityForResult(picker, 104)
        } catch (_: ActivityNotFoundException) {
            pendingCopy = null
            message("O seletor de destino do Android está indisponível.")
        }
    }

    private fun copy(source: Uri, target: Uri) {
        if (target.scheme != "content" || source == target) {
            message("Escolha um novo arquivo de destino.")
            return
        }
        copying = true
        scope.launch {
            try {
                withContext(Dispatchers.IO) {
                    try {
                        val input = contentResolver.openInputStream(source) ?: throw IOException("Arquivo indisponível")
                        input.use { original ->
                            val output = contentResolver.openOutputStream(target, "wt") ?: throw IOException("Destino indisponível")
                            output.use { destination ->
                                val buffer = ByteArray(64 * 1024)
                                while (true) {
                                    ensureActive()
                                    val count = original.read(buffer)
                                    if (count < 0) break
                                    destination.write(buffer, 0, count)
                                }
                            }
                        }
                    } catch (error: Exception) {
                        runCatching { DocumentsContract.deleteDocument(contentResolver, target) }
                        throw error
                    }
                }
                message("Cópia salva no destino escolhido.")
            } catch (error: CancellationException) {
                throw error
            } catch (_: Exception) {
                message("Não foi possível salvar a cópia. Confira o acesso ao arquivo e o espaço no destino.")
            } finally {
                copying = false
            }
        }
    }

    private fun handoff(file: FileLink, share: Boolean) {
        val mime = runCatching { contentResolver.getType(file.uri) }.getOrNull() ?: "application/octet-stream"
        val intent = Intent(if (share) Intent.ACTION_SEND else Intent.ACTION_VIEW).apply {
            if (share) {
                type = mime
                putExtra(Intent.EXTRA_STREAM, file.uri)
            } else setDataAndType(file.uri, mime)
            clipData = ClipData.newRawUri(file.name, file.uri)
            addFlags(read)
        }
        try {
            startActivity(Intent.createChooser(intent, if (share) "Compartilhar arquivo" else "Abrir arquivo"))
        } catch (_: ActivityNotFoundException) {
            message("Nenhum app está disponível para este arquivo.")
        } catch (_: SecurityException) {
            message("O acesso expirou. Selecione o arquivo novamente.")
        }
    }

    private fun message(text: String) = Toast.makeText(this, text, Toast.LENGTH_LONG).show()

    override fun onDestroy() {
        scope.cancel()
        super.onDestroy()
    }
}
