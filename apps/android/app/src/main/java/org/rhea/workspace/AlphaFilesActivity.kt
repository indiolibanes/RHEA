package org.rhea.workspace

import android.app.Activity
import android.app.AlertDialog
import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.provider.OpenableColumns
import android.widget.LinearLayout
import android.widget.Toast
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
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

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        links = readLinks()
        val body = alphaRoot()
        alphaBack(body)
        body.alphaAdd(alphaTitle("Arquivos locais"), 16)
        body.alphaAdd(alphaText("Abra ou compartilhe arquivos com o seletor do Android. Os atalhos apontam para os arquivos originais.",
            15, AlphaPalette.muted), 7)
        body.alphaAdd(alphaButton("Selecionar arquivos", primary = true, action = ::pick), 16)
        list = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        body.alphaAdd(list, 16)
        render()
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
        if (requestCode != 103 || resultCode != RESULT_OK || data == null) return
        val selected = buildList {
            data.data?.let(::add)
            data.clipData?.let { clip -> for (index in 0 until clip.itemCount) add(clip.getItemAt(index).uri) }
        }.filter { it.scheme == "content" }.distinct()
        if (selected.isEmpty()) return
        scope.launch {
            val newLinks = withContext(Dispatchers.IO) {
                selected.map { uri ->
                    val name = runCatching {
                        contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)
                            ?.use { cursor -> if (cursor.moveToFirst()) cursor.getString(0) else null }
                    }.getOrNull().orEmpty().ifBlank { "Arquivo selecionado" }
                    val saved = runCatching { contentResolver.takePersistableUriPermission(uri, read) }.isSuccess
                    FileLink(uri, name) to saved
                }
            }
            val retained = newLinks.filter { it.second }.map { it.first }
            val temporary = newLinks.filterNot { it.second }.map { it.first }
            persist((retained + links).distinctBy { it.uri })
            if (newLinks.size == 1) showActions(newLinks.single().first)
            else if (temporary.isNotEmpty()) {
                AlertDialog.Builder(this@AlphaFilesActivity).setTitle("Arquivos disponíveis nesta sessão")
                    .setItems(temporary.map { it.name }.toTypedArray()) { _, index -> showActions(temporary[index]) }
                    .setNegativeButton("Fechar", null).show()
            }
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
        if (links.isEmpty()) list.alphaAdd(alphaText("Os atalhos dos arquivos selecionados aparecem aqui.", 14, AlphaPalette.muted))
        for (link in links) list.alphaAdd(alphaButton(link.name) { showActions(link) }, 8)
    }

    private fun showActions(file: FileLink) {
        val remembered = links.any { it.uri == file.uri }
        val options = mutableListOf("Abrir com…", "Compartilhar")
        if (remembered) options.add("Remover atalho")
        AlertDialog.Builder(this).setTitle(file.name).setItems(options.toTypedArray()) { _, which ->
            when (which) {
                0 -> handoff(file, false)
                1 -> handoff(file, true)
                2 -> {
                    runCatching { contentResolver.releasePersistableUriPermission(file.uri, read) }
                    persist(links.filterNot { it.uri == file.uri })
                }
            }
        }.setNegativeButton("Fechar", null).show()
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
