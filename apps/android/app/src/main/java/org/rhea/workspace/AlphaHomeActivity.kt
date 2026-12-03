package org.rhea.workspace

import android.app.Activity
import android.app.AlertDialog
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.text.InputType
import android.view.Gravity
import android.view.View
import android.view.inputmethod.EditorInfo
import android.widget.EditText
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast

class AlphaHomeActivity : Activity() {
    private val prefs by lazy { getSharedPreferences("alpha-workspace", Context.MODE_PRIVATE) }
    private var workspace: AlphaWorkspace? = null
    private lateinit var hostLabel: TextView
    private lateinit var hostAction: TextView
    private lateinit var changeHost: TextView

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        workspace = AlphaWorkspace.fromInput(prefs.getString("origin", null) ?: getString(R.string.rhea_workspace_default))
        val body = alphaRoot()
        addHeading(body)
        addWorkspace(body)
        addSection(body, "Biblioteca", listOf(
            Module("Organizar biblioteca", "Shaft no aparelho e Pixiv no Drive", R.drawable.ic_alpha_shaft) {
                startActivity(Intent(this, LibraryChooserActivity::class.java))
            },
            Module("Arquivos locais", "Abrir, compartilhar e salvar atalhos", R.drawable.ic_alpha_files) {
                startActivity(Intent(this, AlphaFilesActivity::class.java))
            },
        ))
        addSection(body, "Armazenamento", listOf(
            route("Arquivos do Drive", "Buscar e organizar", R.drawable.ic_alpha_drive, AlphaDestination.DRIVE),
            route("Enviar ao Drive", "Selecionar arquivos e ver a fila", R.drawable.ic_alpha_upload, AlphaDestination.UPLOAD),
            route("MEGA", "Navegar em pastas compartilhadas", R.drawable.ic_alpha_mega, AlphaDestination.MEGA),
            route("Conexão Google Drive", "Autorizar e testar o acesso", R.drawable.ic_alpha_link, AlphaDestination.DRIVE_SETTINGS),
        ))
        addSection(body, "Biblioteca e mídias", listOf(
            route("Telegram", "Catálogo, metadados e reconstrução", R.drawable.ic_alpha_telegram, AlphaDestination.TELEGRAM),
            route("Íris", "Galerias públicas e pacotes de mídia", R.drawable.iris_original, AlphaDestination.IRIS),
            route("Catálogo do Drive", "Ilustrações e busca por referência", R.drawable.ic_alpha_catalog, AlphaDestination.CATALOG),
        ))
        addSection(body, "Assistentes", listOf(
            route("Conexões MCP", "ChatGPT, Claude, Gemini e permissões", R.drawable.ic_alpha_assistant,
                AlphaDestination.ASSISTANTS),
        ))
    }

    private fun addHeading(body: LinearLayout) {
        val heading = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        heading.addView(RheaBrand(this), LinearLayout.LayoutParams(alphaDp(62), alphaDp(62)).apply { marginEnd = alphaDp(12) })
        heading.addView(alphaTitle("RHEA"), LinearLayout.LayoutParams(0, -2, 1f))
        heading.addView(alphaText("Alpha", 13, AlphaPalette.mint, weight = true).apply {
            background = alphaBackground(AlphaPalette.card, AlphaShape.TAG, AlphaPalette.rule)
            setPadding(alphaDp(12), alphaDp(4), alphaDp(12), alphaDp(4))
        })
        body.alphaAdd(heading)
    }

    private fun addWorkspace(body: LinearLayout) {
        val card = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            background = alphaBackground(AlphaPalette.card, AlphaShape.SURFACE, AlphaPalette.rule)
            setPadding(alphaDp(16), alphaDp(16), alphaDp(16), alphaDp(16))
        }
        card.alphaAdd(alphaText("Workspace", 16, weight = true))
        hostLabel = alphaText("", 14, AlphaPalette.muted)
        card.alphaAdd(hostLabel, 4)
        hostAction = alphaButton("", primary = true) {
            if (workspace == null) configure(null) else open(AlphaDestination.DRIVE)
        }
        card.alphaAdd(hostAction, 12)
        changeHost = alphaButton("Alterar endereço") { configure(null) }
        card.alphaAdd(changeHost, 8)
        card.alphaAdd(alphaButton("Área de trabalho web") { open(AlphaDestination.HOME) }, 8)
        body.alphaAdd(card, 16)
        refreshHost()
    }

    private fun refreshHost() {
        hostLabel.text = workspace?.label ?: "Informe o endereço da sua instalação."
        hostAction.text = if (workspace == null) "Configurar endereço" else "Abrir o Drive"
        changeHost.visibility = if (workspace == null) View.GONE else View.VISIBLE
    }

    private data class Module(val label: String, val description: String, val icon: Int, val open: () -> Unit)

    private fun route(label: String, description: String, icon: Int, destination: AlphaDestination): Module =
        Module(label, description, icon) { open(destination) }

    private fun addSection(body: LinearLayout, name: String, modules: List<Module>) {
        val label = alphaText(name, 20, weight = true).apply { alphaHeading() }
        body.alphaAdd(label, 24)
        val twoColumns = resources.configuration.screenWidthDp >= 360 && resources.configuration.fontScale <= 1.2f
        for (items in modules.chunked(if (twoColumns) 2 else 1)) {
            val row = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
            for (item in items) {
                val tile = LinearLayout(this).apply {
                    orientation = LinearLayout.VERTICAL
                    minimumHeight = alphaDp(116)
                    setPadding(alphaDp(12), alphaDp(12), alphaDp(12), alphaDp(12))
                    background = alphaRipple(AlphaPalette.card, AlphaShape.SURFACE, AlphaPalette.rule)
                    isFocusable = true
                    contentDescription = "${item.label}. ${item.description}"
                    accessibilityDelegate = alphaButtonAccessibility
                    setOnClickListener { item.open() }
                    addView(ImageView(this@AlphaHomeActivity).apply {
                        setImageResource(item.icon)
                        if (item.icon != R.drawable.iris_original) setColorFilter(AlphaPalette.mint)
                        importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
                    }, LinearLayout.LayoutParams(alphaDp(24), alphaDp(24)))
                    alphaAdd(alphaText(item.label, 16, weight = true), 8)
                    alphaAdd(alphaText(item.description, 13, AlphaPalette.muted), 4)
                }
                row.addView(tile, LinearLayout.LayoutParams(0, -1, 1f).apply {
                    if (row.childCount > 0) marginStart = alphaDp(8)
                })
            }
            body.alphaAdd(row, 8)
        }
    }

    private fun configure(pending: AlphaDestination?) {
        val field = EditText(this).apply {
            hint = "https://workspace.exemplo"
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
            isSingleLine = true
            imeOptions = EditorInfo.IME_ACTION_DONE
            setText(workspace?.origin?.toString().orEmpty())
            setSelectAllOnFocus(true)
        }
        val form = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(alphaDp(22), 0, alphaDp(22), 0)
            alphaAdd(field)
        }
        val dialog = AlertDialog.Builder(this).setTitle("Endereço da RHEA")
            .setMessage("Cole o endereço HTTPS que você já usa para abrir a RHEA web.")
            .setView(form).setNegativeButton("Cancelar", null).setPositiveButton("Salvar", null).create()
        dialog.setOnShowListener {
            dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
                val parsed = AlphaWorkspace.fromInput(field.text.toString())
                if (parsed == null) {
                    field.error = "Use o endereço HTTPS do workspace ou de uma página da RHEA."
                } else {
                    workspace = parsed
                    prefs.edit().putString("origin", parsed.origin.toString()).apply()
                    refreshHost()
                    dialog.dismiss()
                    pending?.let(::open)
                }
            }
        }
        field.setOnEditorActionListener { _, actionId, _ ->
            if (actionId != EditorInfo.IME_ACTION_DONE) return@setOnEditorActionListener false
            dialog.getButton(AlertDialog.BUTTON_POSITIVE).performClick()
            true
        }
        dialog.show()
    }

    private fun open(destination: AlphaDestination) {
        if (destination == AlphaDestination.MEGA) {
            startActivity(Intent(this, NativeMegaActivity::class.java))
            return
        }
        val configured = workspace
        if (configured == null) {
            configure(destination)
            return
        }
        if (destination in setOf(AlphaDestination.DRIVE, AlphaDestination.DRIVE_SETTINGS, AlphaDestination.UPLOAD)) {
            startActivity(Intent(this, NativeDriveActivity::class.java))
            return
        }
        if (destination in NativeModuleActivity.supported) {
            startActivity(Intent(this, NativeModuleActivity::class.java).putExtra("module", destination.name))
            return
        }
        val browser = Intent(Intent.ACTION_VIEW, Uri.parse(configured.url(destination))).apply {
            addCategory(Intent.CATEGORY_BROWSABLE)
            // This is the public Custom Tabs protocol used by AndroidX; browsers can fall back to ACTION_VIEW.
            putExtras(Bundle().apply { putBinder("android.support.customtabs.extra.SESSION", null) })
            putExtra("android.support.customtabs.extra.TOOLBAR_COLOR", AlphaPalette.background)
        }
        try {
            startActivity(browser)
        } catch (_: ActivityNotFoundException) {
            Toast.makeText(this, "Nenhum navegador disponível para abrir a RHEA.", Toast.LENGTH_LONG).show()
        }
    }
}
