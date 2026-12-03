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
import android.widget.Toast
import android.window.OnBackInvokedCallback
import android.window.OnBackInvokedDispatcher
import android.widget.ProgressBar
import android.widget.TextView
import java.text.NumberFormat
import java.util.Locale
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

class ShaftMigrationActivity : Activity() {
    private val uiScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private lateinit var session: ShaftSession
    private var backCallback: OnBackInvokedCallback? = null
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
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val retained = lastNonConfigurationInstance as? ShaftSession
        session = retained ?: ShaftSession(applicationContext)
        if (Build.VERSION.SDK_INT >= 33) {
            backCallback = OnBackInvokedCallback(::leave)
            onBackInvokedDispatcher.registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT,
                requireNotNull(backCallback))
        }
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
        uiScope.launch {
            session.state.collect { current ->
                if (current.stage == null && current.leaveAfterPause) {
                    Toast.makeText(this@ShaftMigrationActivity, current.notice, Toast.LENGTH_LONG).show()
                    finish()
                } else render(current)
            }
        }
        if (retained == null) tree?.let(session::check)
    }

    private fun leave() {
        if (session.state.value.stage != ShaftStage.MOVING) {
            finish()
            return
        }
        AlertDialog.Builder(this).setTitle("Pausar a movimentação e sair?")
            .setMessage("A RHEA termina o arquivo atual antes de fechar. As imagens já movidas ficam no destino.")
            .setNegativeButton("Continuar movendo", null)
            .setPositiveButton("Pausar e sair") { _, _ -> session.pause(leave = true) }
            .show()
    }

    @Deprecated("Kept while the app targets the activity-based back callback.")
    @Suppress("DEPRECATION")
    override fun onBackPressed() {
        leave()
    }

    private fun showPreview() {
        val folders = previewFolders(session.state.value.scan?.entries.orEmpty())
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
        val ready = session.state.value.scan?.ready ?: return
        val folders = previewFolders(ready).size
        AlertDialog.Builder(this).setTitle("Mover ${images(ready.size)}?")
            .setMessage("Os arquivos saem de ShaftImages para ${counted(folders, "pasta", "pastas")} de artista. " +
                "A RHEA ainda não desfaz a movimentação.")
            .setNegativeButton("Cancelar", null)
            .setPositiveButton("Mover") { _, _ -> tree?.let(session::move) }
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
            session.notice("O seletor de pastas do Android está indisponível.")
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
            session.check(uri)
        } catch (_: SecurityException) {
            session.notice("Permita o acesso de leitura e gravação à pasta Pictures.")
        } catch (error: IllegalArgumentException) {
            session.notice(error.message ?: "Escolha Pictures no armazenamento do celular.")
        }
    }

    private fun render(state: ShaftScreenState) {
        val busy = state.stage != null
        progressBar.visibility = if (busy) View.VISIBLE else View.GONE
        progressLabel.visibility = progressBar.visibility
        if (busy) {
            window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            progressBar.isIndeterminate = state.total <= 0
            if (state.total > 0) progressBar.setProgress((1000L * state.done / state.total).toInt(), true)
            progressLabel.text = progressMessage(state)
        } else {
            window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        }
        val result = state.scan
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
            state.notice.takeIf(String::isNotBlank),
        ).joinToString("\n\n")
        status.visibility = if (status.text.isEmpty()) View.GONE else View.VISIBLE

        when {
            state.stage == ShaftStage.CHECKING -> action(primary, "Pausar consulta") { session.pause() }
            state.stage == ShaftStage.MOVING -> action(primary, "Pausar movimentação") { session.pause() }
            tree == null -> action(primary, "Selecionar Pictures", ::selectFolder)
            ready > 0 -> action(primary, "Mover ${images(ready)}", ::confirmMove)
            pending > 0 -> action(primary, "Retomar consultas") { tree?.let(session::check) }
            else -> action(primary, "Verificar a pasta") { tree?.let(session::check) }
        }
        primary.alphaEnabled(!state.pausing)
        preview.visibility = if (!busy && ready > 0) View.VISIBLE else View.GONE
        action(secondary, if (!busy && ready > 0 && pending > 0) "Retomar consultas" else null) {
            tree?.let(session::check)
        }
        action(alternate, if (!busy && tree != null) "Trocar pasta" else null, ::selectFolder)
    }

    private fun progressMessage(state: ShaftScreenState): String {
        val checking = state.stage == ShaftStage.CHECKING
        if (state.pausing) {
            return if (checking) "Pausando após a consulta atual…" else "Pausando após o arquivo atual…"
        }
        if (state.total == 0) {
            return if (checking) "Lendo as pastas do Shaft…" else "Preparando a movimentação…"
        }
        val label = if (checking) "Obras consultadas" else "Arquivos processados"
        return "$label: ${numbers.format(state.done)} de ${numbers.format(state.total)}"
    }

    private fun action(button: TextView, title: String?, callback: () -> Unit) {
        button.visibility = if (title == null) View.GONE else View.VISIBLE
        button.text = title.orEmpty()
        button.alphaEnabled(true)
        button.setOnClickListener { callback() }
    }

    @Deprecated("Retains work and the preview across activity configuration changes.")
    override fun onRetainNonConfigurationInstance(): Any = session

    override fun onDestroy() {
        if (Build.VERSION.SDK_INT >= 33) {
            backCallback?.let(onBackInvokedDispatcher::unregisterOnBackInvokedCallback)
        }
        uiScope.cancel()
        if (!isChangingConfigurations) session.close()
        super.onDestroy()
    }
}
