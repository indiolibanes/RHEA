package org.rhea.workspace

import android.animation.LayoutTransition
import android.app.Activity
import android.app.AlertDialog
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.DocumentsContract
import android.view.View
import android.view.WindowManager
import android.widget.ProgressBar
import android.widget.TextView
import java.io.IOException
import java.text.NumberFormat
import java.util.Locale
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

class ShaftMigrationActivity : Activity() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val pauseQuery = AtomicBoolean()
    private val pauseMove = AtomicBoolean()
    private val numbers = NumberFormat.getIntegerInstance(Locale.forLanguageTag("pt-BR"))
    private val preferences by lazy { getSharedPreferences("shaft", Context.MODE_PRIVATE) }
    private val grants = Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION

    private lateinit var status: TextView
    private lateinit var progressLabel: TextView
    private lateinit var progressBar: ProgressBar
    private lateinit var primary: TextView
    private lateinit var preview: TextView
    private lateinit var secondary: TextView
    private lateinit var alternate: TextView

    private var tree: Uri? = null
    private var scan: ShaftScan? = null
    private var task: Job? = null
    private var stage: Stage? = null
    private var notice = ""
    private enum class Stage { CHECKING, MOVING }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val content = alphaRoot()
        content.layoutTransition = LayoutTransition()
        alphaBack(content, ::leave)
        content.alphaAdd(alphaTitle("Organizar Shaft"), 16)
        content.alphaAdd(alphaText("ShaftImages → Shaft/Illusts/Artista (ID)", 15, AlphaPalette.muted), 8)
        status = alphaText("", 16).apply { accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE }
        content.alphaAdd(status, 24)
        progressBar = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply {
            max = 1000
            minimumHeight = alphaDp(12)
        }
        content.alphaAdd(progressBar, 16)
        progressLabel = alphaText("", 14, AlphaPalette.muted).apply {
            accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
        }
        content.alphaAdd(progressLabel, 8)
        primary = alphaButton("", primary = true) {}
        content.alphaAdd(primary, 16)
        preview = alphaButton("Ver prévia por artista", action = ::showPreview)
        content.alphaAdd(preview, 8)
        secondary = alphaButton("") {}
        content.alphaAdd(secondary, 8)
        alternate = alphaButton("") {}
        content.alphaAdd(alternate, 8)
        tree = preferences.getString("pictures", null)?.let(Uri::parse)
        render()
        tree?.let(::readFolder)
    }

    private fun leave() {
        if (stage != Stage.MOVING) {
            finish()
            return
        }
        AlertDialog.Builder(this).setTitle("Interromper a movimentação?")
            .setMessage("Sair agora para a movimentação. As imagens já movidas continuam no destino.")
            .setNegativeButton("Continuar movendo", null)
            .setPositiveButton("Sair") { _, _ -> finish() }
            .show()
    }

    @Deprecated("Kept while the app targets the activity-based back callback.")
    @Suppress("DEPRECATION")
    override fun onBackPressed() {
        if (stage == Stage.MOVING) leave() else super.onBackPressed()
    }

    private fun showPreview() {
        val folders = previewFolders(scan?.entries.orEmpty())
        if (folders.isEmpty()) return
        val labels = folders.map { (folder, files) -> "$folder · ${images(files.size)}" }
        AlertDialog.Builder(this).setTitle("Prévia por artista")
            .setItems(labels.toTypedArray()) { _, index ->
                val (folder, files) = folders[index]
                AlertDialog.Builder(this).setTitle(folder)
                    .setItems(files.toTypedArray(), null)
                    .setPositiveButton("Voltar à lista") { _, _ -> showPreview() }
                    .show()
            }
            .setNegativeButton("Fechar", null)
            .show()
    }

    private fun confirmMove() {
        val ready = scan?.ready ?: return
        val folders = previewFolders(ready).size
        AlertDialog.Builder(this).setTitle("Mover ${images(ready.size)}?")
            .setMessage("Os arquivos saem de ShaftImages para ${counted(folders, "pasta", "pastas")} de artista. " +
                "A RHEA ainda não desfaz a movimentação.")
            .setNegativeButton("Cancelar", null)
            .setPositiveButton("Mover") { _, _ -> moveReady() }
            .show()
    }

    @Suppress("DEPRECATION")
    private fun selectFolder() {
        val select = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE).apply {
            addFlags(grants or Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION)
            putExtra(DocumentsContract.EXTRA_INITIAL_URI,
                DocumentsContract.buildDocumentUri("com.android.externalstorage.documents", "primary:Pictures"))
        }
        try {
            startActivityForResult(select, 101)
        } catch (_: android.content.ActivityNotFoundException) {
            notice = "O seletor de pastas do Android está indisponível."
            render()
        }
    }

    @Deprecated("Receives the result of the Android storage picker.")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode != 101 || resultCode != RESULT_OK) return
        val uri = data?.data ?: return
        try {
            ShaftStorage(applicationContext, uri)
            contentResolver.takePersistableUriPermission(uri, grants)
            tree?.takeUnless { it == uri }?.let { previous ->
                runCatching { contentResolver.releasePersistableUriPermission(previous, grants) }
            }
            tree = uri
            preferences.edit().putString("pictures", uri.toString()).apply()
            readFolder(uri)
        } catch (_: SecurityException) {
            notice = "Permita o acesso de leitura e gravação à pasta Pictures."
            render()
        } catch (error: IllegalArgumentException) {
            notice = error.message ?: "Escolha Pictures no armazenamento do celular."
            render()
        }
    }

    private fun readFolder(uri: Uri) {
        scan = null
        pauseQuery.set(false)
        runStage(Stage.CHECKING) {
            scan = ShaftStorage(applicationContext, uri).scan(pauseQuery::get) { done, total ->
                updateProgress("Obras consultadas", done, total)
            }
        }
    }

    private fun moveReady() {
        val ready = scan ?: return
        val uri = tree ?: return
        scan = null
        pauseMove.set(false)
        runStage(Stage.MOVING) {
            val outcome = ShaftStorage(applicationContext, uri).apply(ready, pauseMove::get) { done, total ->
                updateProgress("Arquivos processados", done, total)
            }
            notice = moveSummary(outcome.moved, outcome.conflicts, outcome.failed, outcome.paused)
        }
    }

    private fun runStage(next: Stage, block: suspend () -> Unit) {
        if (stage != null) return
        stage = next
        notice = ""
        progressBar.isIndeterminate = true
        progressLabel.text = if (next == Stage.CHECKING) "Lendo as pastas do Shaft…" else "Preparando a movimentação…"
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        render()
        task = scope.launch {
            try {
                block()
            } catch (error: CancellationException) {
                notice = "Operação pausada. Verifique a pasta para retomar."
                throw error
            } catch (_: SecurityException) {
                notice = "Selecione Pictures novamente para permitir a leitura e a gravação."
            } catch (error: IllegalArgumentException) {
                notice = error.message ?: "Verifique a pasta selecionada."
            } catch (error: IOException) {
                notice = error.message ?: "A operação foi interrompida. Verifique a pasta para retomar."
            } catch (_: Exception) {
                notice = "A operação foi interrompida. Verifique a pasta para retomar."
            } finally {
                stage = null
                window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                if (!isDestroyed) render()
            }
        }
    }

    private suspend fun updateProgress(label: String, done: Int, total: Int) = withContext(Dispatchers.Main) {
        progressBar.isIndeterminate = total <= 0
        if (total > 0) progressBar.setProgress((1000L * done / total).toInt(), true)
        progressLabel.text = "$label: ${numbers.format(done)} de ${numbers.format(total)}"
    }

    private fun render() {
        val busy = stage != null
        progressBar.visibility = if (busy) View.VISIBLE else View.GONE
        progressLabel.visibility = progressBar.visibility
        val result = scan
        val ready = result?.ready?.size ?: 0
        val pending = result?.entries?.count { it.disposition == ShaftDisposition.PENDING } ?: 0
        val remaining = (result?.entries?.size ?: 0) - ready - pending
        status.text = listOfNotNull(
            if (tree == null) "Selecione Pictures. Somente os IDs das obras são consultados no Pixiv." else null,
            result?.let {
                "${numbers.format(ready)} de ${images(it.entries.size)} " +
                    if (ready == 1) "pronta para mover." else "prontas para mover."
            },
            result?.ready?.takeIf { ready > 0 }?.let { entries ->
                val folders = entries.mapNotNull(ShaftEntry::folder).distinct()
                "${counted(folders.size, "artista", "artistas")}. Exemplo: ${folders.take(3).joinToString()}."
            },
            if (pending > 0) {
                "${images(pending)} ${if (pending == 1) "aguarda" else "aguardam"} consulta de autoria."
            } else null,
            if (remaining > 0) {
                "${images(remaining)} ${if (remaining == 1) "fica" else "ficam"} na origem por falta de ID, " +
                    "autoria incerta ou conflito."
            } else null,
            result?.pause,
            notice.takeIf(String::isNotBlank),
        ).joinToString("\n\n")
        status.visibility = if (status.text.isEmpty()) View.GONE else View.VISIBLE

        when {
            stage == Stage.CHECKING -> action(primary, "Pausar consulta") {
                pauseQuery.set(true)
                primary.alphaEnabled(false)
                progressLabel.text = "Pausando após a consulta atual…"
            }
            stage == Stage.MOVING -> action(primary, "Pausar movimentação") {
                pauseMove.set(true)
                primary.alphaEnabled(false)
                progressLabel.text = "Pausando após o arquivo atual…"
            }
            tree == null -> action(primary, "Selecionar Pictures", ::selectFolder)
            ready > 0 -> action(primary, "Mover ${images(ready)}", ::confirmMove)
            pending > 0 -> action(primary, "Retomar consultas") { tree?.let(::readFolder) }
            else -> action(primary, "Verificar a pasta") { tree?.let(::readFolder) }
        }
        preview.visibility = if (!busy && ready > 0) View.VISIBLE else View.GONE
        action(secondary, if (!busy && ready > 0 && pending > 0) "Retomar consultas" else null) { tree?.let(::readFolder) }
        action(alternate, if (!busy && tree != null) "Trocar pasta" else null, ::selectFolder)
    }

    private fun action(button: TextView, title: String?, callback: () -> Unit) {
        button.visibility = if (title == null) View.GONE else View.VISIBLE
        button.text = title.orEmpty()
        button.alphaEnabled(true)
        button.setOnClickListener { callback() }
    }

    override fun onDestroy() {
        scope.cancel()
        super.onDestroy()
    }
}
