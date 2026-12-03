package org.rhea.workspace

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.graphics.Typeface
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.DocumentsContract
import android.view.View
import android.view.WindowInsets
import android.view.WindowManager
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.ScrollView
import android.widget.TextView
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
    private val numbers = NumberFormat.getIntegerInstance(Locale.forLanguageTag("pt-BR"))
    private val preferences by lazy { getSharedPreferences("shaft", Context.MODE_PRIVATE) }
    private val grants = Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION

    private lateinit var status: TextView
    private lateinit var progressLabel: TextView
    private lateinit var progressBar: ProgressBar
    private lateinit var primary: Button
    private lateinit var secondary: Button
    private lateinit var alternate: Button

    private var tree: Uri? = null
    private var scan: ShaftScan? = null
    private var task: Job? = null
    private var stage: Stage? = null
    private var notice = ""
    private enum class Stage { CHECKING, MOVING }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val content = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(24), dp(28), dp(24), dp(20))
        }
        val scroll = ScrollView(this).apply {
            isFillViewport = true
            setBackgroundColor(Color.rgb(16, 25, 35))
            addView(content)
        }
        if (Build.VERSION.SDK_INT >= 30) {
            scroll.setOnApplyWindowInsetsListener { view, insets ->
                val bars = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout())
                view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
                insets
            }
        }
        setContentView(scroll)
        content.addView(label("RHEA", 15, 0).apply { setTextColor(Color.rgb(162, 222, 199)) })
        content.addView(label("Organizar Shaft por artista", 30, 12).apply { typeface = Typeface.DEFAULT_BOLD })
        content.addView(label("ShaftImages → Shaft/Illusts/Artista (ID)", 16, 10))
        status = label("", 17, 20).apply { accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE }
        content.addView(status)
        progressBar = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply {
            max = 1000
            minimumHeight = dp(12)
        }
        content.addView(progressBar)
        progressLabel = label("", 15, 8).apply { accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE }
        content.addView(progressLabel)
        primary = addButton(content)
        secondary = addButton(content)
        alternate = addButton(content)
        tree = preferences.getString("pictures", null)?.let(Uri::parse)
        render()
        tree?.let(::readFolder)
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
        runStage(Stage.MOVING) {
            val outcome = ShaftStorage(applicationContext, uri).apply(ready) { done, total ->
                updateProgress("Arquivos processados", done, total)
            }
            notice = buildString {
                append("${numbers.format(outcome.moved)} imagens movidas.")
                if (outcome.conflicts > 0) append(" ${numbers.format(outcome.conflicts)} conflitos ignorados.")
                if (outcome.failed > 0) append(" O Android não moveu ${numbers.format(outcome.failed)} imagens.")
            }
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
        if (total > 0) progressBar.progress = (1000L * done / total).toInt()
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
            result?.let { "${numbers.format(ready)} de ${numbers.format(it.entries.size)} imagens prontas para mover." },
            result?.ready?.takeIf { ready > 0 }?.let { entries ->
                val folders = entries.mapNotNull(ShaftEntry::folder).distinct()
                "${numbers.format(folders.size)} artistas. Exemplo: ${folders.take(3).joinToString()}."
            },
            if (pending > 0) "${numbers.format(pending)} imagens aguardam consulta de autoria." else null,
            if (remaining > 0) "${numbers.format(remaining)} ficam na origem por falta de ID, autoria incerta ou conflito." else null,
            result?.pause,
            notice.takeIf(String::isNotBlank),
        ).joinToString("\n\n")
        status.visibility = if (status.text.isEmpty()) View.GONE else View.VISIBLE

        when {
            stage == Stage.CHECKING -> action(primary, "Pausar consulta") {
                pauseQuery.set(true)
                primary.isEnabled = false
                progressLabel.text = "Pausando após a consulta atual…"
            }
            stage == Stage.MOVING -> action(primary, "Pausar movimentação") { task?.cancel() }
            tree == null -> action(primary, "Selecionar Pictures", ::selectFolder)
            ready > 0 -> action(primary, "Mover ${numbers.format(ready)} imagens", ::moveReady)
            else -> action(primary, "Verificar a pasta") { tree?.let(::readFolder) }
        }
        action(secondary, if (!busy && ready > 0 && pending > 0) "Retomar consultas" else null) { tree?.let(::readFolder) }
        action(alternate, if (!busy && tree != null) "Trocar pasta" else null, ::selectFolder)
    }

    private fun label(message: String, size: Int, top: Int) = TextView(this).apply {
        text = message
        textSize = size.toFloat()
        setTextColor(Color.rgb(237, 245, 249))
        setPadding(0, dp(top), 0, dp(8))
    }

    private fun addButton(parent: LinearLayout): Button = Button(this).apply {
        isAllCaps = false
        minHeight = dp(48)
        parent.addView(this, LinearLayout.LayoutParams(-1, -2).apply { topMargin = dp(8) })
    }

    private fun action(button: Button, title: String?, callback: () -> Unit) {
        button.visibility = if (title == null) View.GONE else View.VISIBLE
        button.text = title.orEmpty()
        button.isEnabled = true
        button.setOnClickListener { callback() }
    }

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()

    override fun onDestroy() {
        scope.cancel()
        super.onDestroy()
    }
}
