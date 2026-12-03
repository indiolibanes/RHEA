package org.rhea.workspace

import android.app.Activity
import android.app.AlertDialog
import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.view.View
import android.view.inputmethod.EditorInfo
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

class NativeDriveActivity : Activity() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var drive: NativeDrive? = null
    private var load: Job? = null
    private var folder = "root"
    private var search = ""
    private var view = ""
    private var next = ""
    private var notice = ""
    private var lookingUp = false
    private var connected = false
    private var authenticating = false
    private var needsAccess = true
    private var organizing = false
    private var transferAccount: String? = null
    private var transferFolder: DriveItem? = null
    private var transferFile: DriveItem? = null
    private var current: DriveListing? = null
    private var files = emptyList<DriveItem>()
    private val trail = mutableListOf<String>()
    private lateinit var status: TextView
    private lateinit var controls: LinearLayout
    private lateinit var rows: LinearLayout
    private lateinit var work: LinearLayout
    private lateinit var find: EditText

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val workspace = configuredWorkspace(this)
        drive = workspace?.let { NativeDrive(applicationContext, it) }
        organizing = intent.getBooleanExtra("organize", false) || savedInstanceState?.getBoolean("organize") == true
        folder = savedInstanceState?.getString("folder") ?: "root"
        search = savedInstanceState?.getString("search").orEmpty()
        view = savedInstanceState?.getString("view").orEmpty()
        trail.addAll(savedInstanceState?.getStringArrayList("trail").orEmpty())
        transferAccount = savedInstanceState?.getString("transfer-account")
        transferFolder = savedInstanceState?.getString("transfer-folder")?.let {
            DriveItem(it, "", "application/vnd.google-apps.folder", null, null)
        }
        transferFile = savedInstanceState?.getString("transfer-file")?.let {
            DriveItem(it, "", "application/octet-stream", null,
                savedInstanceState.getLong("transfer-size", -1L).takeIf { value -> value >= 0 })
        }

        val body = alphaRoot()
        alphaBack(body)
        body.alphaAdd(alphaTitle(if (organizing) "Organizar biblioteca" else "Google Drive"), 16)
        status = alphaText("", 15, AlphaPalette.muted).apply {
            accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
        }
        body.alphaAdd(status, 8)
        controls = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        body.alphaAdd(controls, 12)
        work = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        body.alphaAdd(work, 10)
        find = EditText(this).apply {
            hint = "Buscar no Drive"
            isSingleLine = true
            imeOptions = EditorInfo.IME_ACTION_SEARCH
            setText(search)
            setOnEditorActionListener { _, actionId, _ ->
                if (actionId != EditorInfo.IME_ACTION_SEARCH) return@setOnEditorActionListener false
                search = text.toString().trim()
                view = ""
                refresh()
                true
            }
        }
        body.alphaAdd(find, 10)
        rows = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        body.alphaAdd(rows, 12)
        scope.launch {
            var previous: ShaftStage? = null
            CloudLibraryWork.state.collect {
                renderWork(it)
                if (it.origin == drive?.workspace?.origin?.toASCIIString() &&
                    previous == ShaftStage.MOVING && it.stage == null && connected) refresh()
                previous = it.stage
            }
        }
        if (workspace == null) {
            notice = "Configure o endereço do workspace na tela inicial."
            render()
        } else if (!receive(intent.data)) refresh()
    }

    override fun onSaveInstanceState(out: Bundle) {
        super.onSaveInstanceState(out)
        out.putBoolean("organize", organizing)
        out.putString("folder", folder)
        out.putString("search", search)
        out.putString("view", view)
        out.putStringArrayList("trail", ArrayList(trail))
        out.putString("transfer-account", transferAccount)
        out.putString("transfer-folder", transferFolder?.id)
        out.putString("transfer-file", transferFile?.id)
        out.putLong("transfer-size", transferFile?.size ?: -1L)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        if (!receive(intent.data)) refresh()
    }

    private fun receive(uri: Uri?): Boolean {
        if (uri == null || uri.scheme != "org.rhea.workspace" || uri.authority != null) return false
        val api = drive ?: return false
        if (uri.path == "/drive/connected") { refresh(); return true }
        if (uri.path != "/oauth/callback") return false
        intent.data = null
        load?.cancel()
        load = scope.launch {
            authenticating = true
            notifyStatus("Concluindo a autorização do workspace…")
            try {
                api.access.complete(uri)
                authenticating = false
                refresh()
            } catch (error: CancellationException) {
                throw error
            } catch (_: Exception) {
                authenticating = false
                needsAccess = true
                notifyStatus("A autorização não foi concluída. Entre no workspace novamente.")
            }
        }
        return true
    }

    private fun refresh(append: Boolean = false) {
        val api = drive ?: return
        if (authenticating) return
        val cursor = if (append) next else ""
        val parent = folder
        val term = search
        val mode = view
        load?.cancel()
        lookingUp = true
        notifyStatus("Consultando o Drive…")
        load = scope.launch {
            try {
                needsAccess = !api.access.isConnected()
                if (needsAccess) {
                    connected = false
                    notice = "Entre no workspace para consultar o Drive."
                    return@launch
                }
                val listing = api.listing(parent, term, mode, cursor)
                connected = listing.connected
                if (append && current?.account != listing.account) {
                    files = emptyList()
                    current = null
                    next = ""
                    notice = "A conta mudou. Atualize a lista antes de continuar."
                } else {
                    current = listing
                    files = if (append) (files + listing.files).distinctBy(DriveItem::id) else listing.files
                    next = listing.next
                    notice = if (connected) "Conta Google: ${listing.name}" else "Autorize sua conta Google para acessar o Drive."
                }
            } catch (error: CancellationException) {
                throw error
            } catch (error: NativeApiError) {
                if (error.status == 401) {
                    needsAccess = true
                    connected = false
                    files = emptyList()
                }
                notice = error.message.orEmpty()
            } catch (_: Exception) {
                notice = "Não foi possível consultar o workspace. Confira a conexão e tente novamente."
            } finally {
                if (kotlin.coroutines.coroutineContext[kotlinx.coroutines.Job]?.isCancelled != true) {
                    lookingUp = false
                    render()
                }
            }
        }
    }

    private fun login() {
        val api = drive ?: return
        load?.cancel()
        load = scope.launch {
            authenticating = true
            notifyStatus("Preparando o acesso ao workspace…")
            try {
                browser(api.access.loginUrl())
                notice = "Conclua o login para voltar à RHEA."
            } catch (error: CancellationException) {
                throw error
            } catch (error: NativeApiError) {
                notice = error.message.orEmpty()
            } catch (_: Exception) {
                notice = "A autorização não está disponível. Confira a configuração do Cloudflare Access."
            } finally {
                authenticating = false
                render()
            }
        }
    }

    private fun browser(uri: Uri) {
        try {
            startActivity(Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE))
        } catch (_: ActivityNotFoundException) {
            notifyStatus("Nenhum navegador disponível para autorizar o acesso.")
        }
    }

    @Suppress("DEPRECATION")
    private fun pickUpload(parent: DriveItem) {
        transferAccount = current?.account
        transferFolder = parent
        startActivityForResult(Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = "*/*"
        }, 221)
    }

    @Suppress("DEPRECATION")
    private fun pickDownload(file: DriveItem) {
        transferAccount = current?.account
        transferFile = file
        startActivityForResult(Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = file.mime
            putExtra(Intent.EXTRA_TITLE, cleanDocumentName(file.name))
        }, 222)
    }

    @Deprecated("Result from the system document picker.")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        val api = drive ?: return
        val account = transferAccount ?: return
        val destination = data?.data
        if (resultCode == RESULT_OK && destination?.scheme == "content") {
            if (requestCode == 221) transferFolder?.let { CloudLibraryWork.upload(this, api, it, account, destination) }
            if (requestCode == 222) transferFile?.let { CloudLibraryWork.download(this, api, it, account, destination) }
        }
        transferAccount = null
        transferFolder = null
        transferFile = null
    }

    private fun render() {
        status.text = notice
        controls.removeAllViews()
        find.visibility = if (connected) View.VISIBLE else View.GONE
        if (drive == null) return
        if (lookingUp || authenticating) return
        if (needsAccess) controls.alphaAdd(alphaButton("Entrar no workspace", primary = true, action = ::login))
        else if (!connected) {
            controls.alphaAdd(alphaButton("Autorizar Drive completo", primary = true) {
                AlertDialog.Builder(this).setTitle("Autorizar Drive completo")
                    .setMessage("O Google vai pedir permissão para ler e organizar os arquivos da sua conta. A escolha da pasta para organizar é feita depois, na RHEA.")
                    .setNegativeButton("Cancelar", null).setPositiveButton("Continuar") { _, _ ->
                        browser(Uri.parse(drive!!.workspace.origin.toASCIIString() + "/api/rhea/mobile-drive-connect"))
                    }.show()
            })
        }
        controls.alphaAdd(alphaButton("Atualizar") { refresh() }, 7)
        if (connected) {
            controls.alphaAdd(alphaButton("Compartilhados comigo") {
                search = ""
                find.setText("")
                view = "shared"
                refresh()
            }, 7)
            controls.alphaAdd(alphaButton("Drives compartilhados") {
                search = ""
                find.setText("")
                view = "drives"
                refresh()
            }, 7)
            if (folder != "root" || search.isNotBlank() || view.isNotBlank()) controls.alphaAdd(alphaButton("Meu Drive") {
                trail.clear()
                folder = "root"
                search = ""
                find.setText("")
                view = ""
                refresh()
            }, 7)
            if (search.isBlank() && view.isBlank() && trail.isNotEmpty()) controls.alphaAdd(alphaButton("Pasta anterior") {
                folder = trail.removeAt(trail.lastIndex)
                refresh()
            }, 7)
        }
        rows.removeAllViews()
        if (!connected) return
        current?.folder?.let { location ->
            rows.alphaAdd(alphaText(location.name, 20, weight = true).apply { alphaHeading() })
            if (organizing) rows.alphaAdd(alphaButton("Preparar prévia desta pasta", primary = true) {
                drive?.let { CloudLibraryWork.scan(this, it, location) }
            }, 8)
            else rows.alphaAdd(alphaButton("Enviar arquivo para esta pasta", primary = true) { pickUpload(location) }, 8)
        }
        if (files.isEmpty()) rows.alphaAdd(alphaText("Nenhum arquivo nesta visualização.", 14, AlphaPalette.muted), 8)
        for (item in files) {
            rows.alphaAdd(alphaButton(if (item.folder) "Pasta · ${item.name}" else item.name) {
                if (item.folder) {
                    trail.add(folder)
                    folder = item.id
                    search = ""
                    find.setText("")
                    view = ""
                    refresh()
                } else {
                    val dialog = AlertDialog.Builder(this).setTitle(item.name).setMessage(item.mime)
                        .setNegativeButton("Fechar", null)
                    if (item.size != null) dialog.setPositiveButton("Salvar cópia") { _, _ -> pickDownload(item) }
                    val parent = current?.folder
                    val account = current?.account
                    if (parent != null && account != null && item.version != null) {
                        dialog.setNeutralButton("Renomear") { _, _ ->
                            val input = EditText(this).apply { setText(item.name); selectAll() }
                            AlertDialog.Builder(this).setTitle("Renomear no Drive").setView(input)
                                .setNegativeButton("Cancelar", null).setPositiveButton("Salvar") { _, _ ->
                                    scope.launch {
                                        try {
                                            drive?.access?.request("/api/rhea/mobile-drive-rename", org.json.JSONObject()
                                                .put("account", account).put("folder", parent.id).put("fileId", item.id)
                                                .put("version", item.version).put("name", input.text.toString()))
                                            refresh()
                                        } catch (e: java.io.IOException) { notifyStatus(e.message.orEmpty()) }
                                    }
                                }.show()
                        }
                    }
                    dialog.show()
                }
            }, 7)
        }
        if (next.isNotEmpty()) rows.alphaAdd(alphaButton("Carregar mais") { refresh(append = true) }, 8)
    }

    private fun renderWork(state: CloudWorkState) {
        work.removeAllViews()
        val api = drive ?: return
        if (state.origin != api.workspace.origin.toASCIIString()) return
        if (state.stage != null) {
            val label = if (state.stage == ShaftStage.CHECKING) "Preparando a prévia"
            else if (state.plan != null) "Movendo imagens" else "Transferindo arquivo"
            work.alphaAdd(alphaText(listOf(label, state.progress).filter { it.isNotBlank() }.joinToString(" · "), 15))
            work.alphaAdd(alphaButton("Pausar") { CloudLibraryWork.pause() }, 7)
            return
        }
        if (state.notice.isNotBlank()) work.alphaAdd(alphaText(state.notice, 15))
        val plan = state.plan ?: return
        val folders = plan.ready.groupBy(DriveMove::destination)
        work.alphaAdd(alphaText("${plan.folder.name} · ${images(plan.ready.size)} prontas · ${plan.pending} pendentes · ${plan.excluded} sem destino seguro", 15), 7)
        if (folders.isEmpty()) return
        work.alphaAdd(alphaButton("Ver prévia por artista") {
            val entries = folders.entries.sortedBy { it.key }
            AlertDialog.Builder(this).setTitle("Prévia por artista")
                .setItems(entries.map { "${it.key} · ${images(it.value.size)}" }.toTypedArray()) { _, position ->
                    val group = entries[position]
                    AlertDialog.Builder(this).setTitle(group.key).setItems(group.value.map { it.file.name }.toTypedArray(), null)
                        .setPositiveButton("Fechar", null).show()
                }.setNegativeButton("Fechar", null).show()
        }, 7)
        work.alphaAdd(alphaButton("Mover ${images(plan.ready.size)}", primary = true) {
            AlertDialog.Builder(this).setTitle("Mover ${images(plan.ready.size)}?")
                .setMessage("Destino: pastas de artista em ${plan.folder.name}.")
                .setNegativeButton("Cancelar", null).setPositiveButton("Mover") { _, _ ->
                    CloudLibraryWork.move(this, api, plan)
                }.show()
        }, 7)
    }

    private fun notifyStatus(text: String) { notice = text; render() }

    override fun onDestroy() {
        scope.cancel()
        super.onDestroy()
    }
}
