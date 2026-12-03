package org.rhea.workspace

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.view.View
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import java.io.IOException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject

/** Native read and discovery surfaces backed by the same authorized RHEA endpoints as the web app. */
class NativeModuleActivity : Activity() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private lateinit var module: AlphaDestination
    private lateinit var message: TextView
    private lateinit var results: LinearLayout
    private lateinit var action: TextView
    private lateinit var access: NativeAccess
    private var running = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val choice = runCatching { AlphaDestination.valueOf(intent.getStringExtra("module").orEmpty()) }.getOrNull()
        val workspace = configuredWorkspace(this)
        if (choice !in supported || workspace == null) { finish(); return }
        module = requireNotNull(choice)
        access = NativeAccess(applicationContext, workspace)
        val body = alphaRoot()
        alphaBack(body)
        if (module == AlphaDestination.IRIS) {
            body.alphaAdd(android.widget.ImageView(this).apply {
                setImageResource(R.drawable.iris_original)
                adjustViewBounds = true
                maxHeight = alphaDp(54)
                importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
            }, 10, alphaDp(54))
        }
        body.alphaAdd(alphaTitle(title()), 12)
        message = alphaText("", 15, AlphaPalette.muted).apply {
            accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
        }
        body.alphaAdd(message, 8)
        val url = EditText(this).apply {
            hint = "URL da galeria"
            isSingleLine = true
            inputType = android.text.InputType.TYPE_CLASS_TEXT or android.text.InputType.TYPE_TEXT_VARIATION_URI
        }
        if (module == AlphaDestination.IRIS) body.alphaAdd(url, 10)
        action = alphaButton(if (module == AlphaDestination.IRIS) "Procurar imagens" else "Atualizar", primary = true) {
            refresh(url.text.toString().trim())
        }
        body.alphaAdd(action, 10)
        body.alphaAdd(alphaButton("Conectar ao workspace") {
            startActivity(Intent(this, NativeDriveActivity::class.java))
        }, 7)
        results = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        body.alphaAdd(results, 16)
    }

    override fun onResume() {
        super.onResume()
        if (::module.isInitialized && module != AlphaDestination.IRIS) refresh("")
    }

    private fun title(): String = when (module) {
        AlphaDestination.CATALOG -> "Catálogo do Drive"
        AlphaDestination.TELEGRAM -> "Telegram"
        AlphaDestination.IRIS -> "Íris"
        else -> "Conexões MCP"
    }

    private fun refresh(url: String) {
        if (running) return
        if (module == AlphaDestination.IRIS && (url.isBlank() || url.length > 2048)) {
            message.text = "Informe a URL da galeria."
            return
        }
        running = true
        action.alphaEnabled(false)
        results.removeAllViews()
        message.text = "Consultando o workspace…"
        scope.launch {
            try {
                when (module) {
                    AlphaDestination.CATALOG -> catalog("", "")
                    AlphaDestination.TELEGRAM -> telegram()
                    AlphaDestination.IRIS -> iris(url, null)
                    else -> assistants()
                }
            } catch (error: CancellationException) {
                throw error
            } catch (error: IOException) {
                message.text = error.message ?: "O workspace está indisponível."
            } catch (_: Exception) {
                message.text = "O servidor retornou uma resposta inesperada."
            } finally {
                running = false
                action.alphaEnabled(true)
            }
        }
    }

    private suspend fun catalog(collection: String, folder: String) {
        val query = Uri.Builder().apply {
            if (collection.isNotBlank()) appendQueryParameter("collection", collection)
            if (folder.isNotBlank()) appendQueryParameter("folder", folder)
        }.build().encodedQuery.orEmpty()
        val data = access.request("/api/rhea/image-catalog-files" + if (query.isNotBlank()) "?" + query else "")
        val collections = data.optJSONArray("collections")
        message.text = "Coleções e imagens do workspace"
        for (item in objects(collections)) {
            val key = item.optString("key")
            if (key.isNotBlank() && key != collection) {
                results.alphaAdd(alphaButton(item.optString("name", key)) { show { catalog(key, "") } }, 8)
            }
        }
        for (item in objects(data.optJSONArray("files"))) {
            val id = item.optString("id")
            val mime = item.optString("mimeType")
            val name = item.optString("name")
            if (mime == "application/vnd.google-apps.folder" && id.isNotBlank()) {
                results.alphaAdd(alphaButton("Pasta · $name") { show { catalog(collection, id) } }, 8)
            } else results.alphaAdd(alphaText(name, 16), 8)
        }
    }

    private suspend fun telegram() {
        val status = access.request("/api/rhea/telegram-mtproto?op=status")
        message.text = when (status.optString("state")) {
            "connected", "ready" -> "Leitor conectado."
            "unconfigured" -> "Leitor do Telegram ainda não configurado."
            else -> "Sessão do leitor indisponível."
        }
        if (status.optString("state") in setOf("connected", "ready")) {
            results.alphaAdd(alphaButton("Consultar tópicos") {
                show {
                    val topics = access.request("/api/rhea/telegram-mtproto?op=forumtopics",
                        JSONObject().put("cursor", JSONObject.NULL))
                    message.text = "Tópicos do fórum"
                    for (topic in objects(topics.optJSONObject("forum")?.optJSONArray("topics"))) {
                        results.alphaAdd(alphaText(topic.optString("title"), 16), 8)
                    }
                }
            }, 8)
        }
    }

    private suspend fun iris(url: String, cursor: String?) {
        val payload = JSONObject().put("mode", "scan").put("url", url)
        cursor?.let { payload.put("before", it) }
        val data = access.request("/api/rhea/iris", payload)
        val items = objects(data.optJSONArray("items"))
        message.text = counted(items.size, "imagem encontrada", "imagens encontradas")
        for (item in items) {
            results.alphaAdd(alphaText(item.optString("title").ifBlank {
                item.optString("name").ifBlank { "Imagem da galeria" }
            }, 16), 8)
        }
        data.optString("next").takeUnless { it.isBlank() || it == "null" }?.let { next ->
            results.alphaAdd(alphaButton("Buscar próxima página") { show { iris(url, next) } }, 8)
        }
    }

    private suspend fun assistants() {
        val data = access.request("/api/rhea/mcp-grants")
        val grants = objects(data.optJSONArray("grants")).filter { it.optBoolean("active", true) }
        message.text = counted(grants.size, "conexão ativa", "conexões ativas")
        for (grant in grants) {
            val label = grant.optString("label").ifBlank { grant.optString("client", "Assistente") }
            results.alphaAdd(alphaText(label, 16, weight = true), 8)
            grant.optString("scope").takeIf(String::isNotBlank)?.let { results.alphaAdd(alphaText(it, 14, AlphaPalette.muted), 4) }
        }
    }

    private fun show(work: suspend () -> Unit) {
        if (running) return
        running = true
        results.removeAllViews()
        message.text = "Consultando o workspace…"
        scope.launch {
            try { work() }
            catch (error: CancellationException) { throw error }
            catch (error: IOException) { message.text = error.message ?: "O workspace está indisponível." }
            catch (_: Exception) { message.text = "O servidor retornou uma resposta inesperada." }
            finally { running = false }
        }
    }

    private fun objects(array: JSONArray?): List<JSONObject> =
        if (array == null) emptyList() else (0 until array.length()).mapNotNull(array::optJSONObject)

    override fun onDestroy() {
        scope.cancel()
        super.onDestroy()
    }

    companion object {
        internal val supported = setOf(AlphaDestination.CATALOG, AlphaDestination.TELEGRAM, AlphaDestination.IRIS, AlphaDestination.ASSISTANTS)
    }
}
