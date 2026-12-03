package org.rhea.workspace

import android.app.Activity
import android.app.AlertDialog
import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URI
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.spec.IvParameterSpec
import javax.crypto.spec.SecretKeySpec
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject

internal data class MegaShare(val handle: String, val key: String) {
    fun link(node: String): String = "https://mega.nz/folder/$handle#$key/file/$node"
}

internal fun megaShare(input: String): MegaShare? {
    val uri = runCatching { URI(input.trim()) }.getOrNull() ?: return null
    if (uri.scheme != "https" || uri.host !in setOf("mega.nz", "mega.io", "mega.co.nz") ||
        uri.rawUserInfo != null || uri.port != -1 || uri.rawQuery != null) return null
    val match = Regex("/folder/([A-Za-z0-9_-]{8})/?#([A-Za-z0-9_-]{22})").matchEntire("${uri.rawPath}#${uri.rawFragment}")
        ?: Regex("/#F!([A-Za-z0-9_-]{8})!([A-Za-z0-9_-]{22})").matchEntire("${uri.rawPath}#${uri.rawFragment}")
        ?: return null
    return MegaShare(match.groupValues[1], match.groupValues[2])
}

internal fun megaAttributes(shareKey: ByteArray, encryptedKey: ByteArray, attributes: ByteArray): String? =
    runCatching {
        if (shareKey.size != 16 || encryptedKey.size !in setOf(16, 32)) return null
        val key = Cipher.getInstance("AES/ECB/NoPadding").apply {
            init(Cipher.DECRYPT_MODE, SecretKeySpec(shareKey, "AES"))
        }.doFinal(encryptedKey)
        val attributeKey = key.copyOf(16)
        if (key.size == 32) for (index in attributeKey.indices) {
            attributeKey[index] = (key[index].toInt() xor key[index + 16].toInt()).toByte()
        }
        val plain = Cipher.getInstance("AES/CBC/NoPadding").apply {
            init(Cipher.DECRYPT_MODE, SecretKeySpec(attributeKey, "AES"), IvParameterSpec(ByteArray(16)))
        }.doFinal(attributes)
        String(plain, Charsets.UTF_8).trimEnd('\u0000').takeIf { it.startsWith("MEGA{") }?.substring(4)
    }.getOrNull()

class NativeMegaActivity : Activity() {
    private data class Node(val id: String, val parent: String, val name: String, val folder: Boolean, val root: Boolean)
    private val handle = Regex("[A-Za-z0-9_-]{8}")
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private lateinit var status: TextView
    private lateinit var rows: LinearLayout
    private var share: MegaShare? = null
    private var nodes = emptyList<Node>()
    private var current: Node? = null
    private var limit = 60
    private var loading = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val body = alphaRoot()
        alphaBack(body)
        body.alphaAdd(alphaTitle("MEGA"), 14)
        val link = EditText(this).apply {
            hint = "Link da pasta compartilhada"
            isSingleLine = true
        }
        body.alphaAdd(link, 10)
        body.alphaAdd(alphaButton("Abrir pasta", primary = true) { fetch(link.text.toString()) }, 10)
        status = alphaText("", 15, AlphaPalette.muted)
        body.alphaAdd(status, 8)
        rows = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        body.alphaAdd(rows, 12)
    }

    private fun fetch(value: String) {
        if (loading) return
        val folder = megaShare(value)
        if (folder == null) { status.text = "Use o link completo da pasta do MEGA, incluindo a chave."; return }
        loading = true
        share = null
        current = null
        nodes = emptyList()
        rows.removeAllViews()
        status.text = "Consultando a pasta…"
        scope.launch {
            try {
                nodes = withContext(Dispatchers.IO) { retrieve(folder) }
                share = folder
                current = nodes.firstOrNull(Node::root) ?: throw IOException("Não foi possível decifrar a pasta.")
                limit = 60
                render()
            } catch (failure: CancellationException) {
                throw failure
            } catch (failure: IOException) {
                status.text = failure.message ?: "A pasta do MEGA está indisponível."
            } catch (_: Exception) {
                status.text = "A pasta do MEGA está indisponível."
            } finally {
                loading = false
            }
        }
    }

    private fun retrieve(share: MegaShare): List<Node> {
        val request = URI("https://g.api.mega.co.nz/cs?id=${System.nanoTime() and Long.MAX_VALUE}&n=${share.handle}")
            .toURL().openConnection() as HttpURLConnection
        val key = Base64.getUrlDecoder().decode(share.key)
        try {
            request.requestMethod = "POST"
            request.instanceFollowRedirects = false
            request.connectTimeout = 15_000
            request.readTimeout = 20_000
            request.doOutput = true
            request.setRequestProperty("Content-Type", "text/plain")
            request.outputStream.use { it.write("""[{"a":"f","c":1,"ca":1,"r":1}]""".toByteArray()) }
            if (request.responseCode != 200) throw IOException("O MEGA recusou a leitura da pasta.")
            val json = request.inputStream.bufferedReader(Charsets.UTF_8).use { reader ->
                val result = StringBuilder()
                val buffer = CharArray(8192)
                while (true) {
                    val size = reader.read(buffer)
                    if (size < 0) break
                    if (result.length + size > 8 * 1024 * 1024) throw IOException("A pasta excede o limite de leitura.")
                    result.append(buffer, 0, size)
                }
                JSONArray(result.toString())
            }
            val files = json.optJSONObject(0)?.optJSONArray("f") ?: throw IOException("O MEGA não disponibilizou esta pasta.")
            val decoder = Base64.getUrlDecoder()
            return (0 until files.length()).mapNotNull { index ->
                val file = files.optJSONObject(index) ?: return@mapNotNull null
                val node = file.optString("h")
                if (!handle.matches(node)) return@mapNotNull null
                val parts = file.optString("k").split('/')
                val combined = parts.firstNotNullOfOrNull { part ->
                    runCatching {
                        val decoded = megaAttributes(key, decoder.decode(part.substringAfterLast(':')),
                            decoder.decode(file.getString("a")))
                        decoded?.let { JSONObject(it).optString("n").takeIf(String::isNotBlank) }
                    }.getOrNull()
                } ?: return@mapNotNull null
                Node(node, file.optString("p"), combined, file.optInt("t", 0) != 0,
                    parts.any { it.substringBefore(':') == node })
            }
        } finally {
            request.disconnect()
        }
    }

    private fun render() {
        val folder = current ?: return
        val items = nodes.filter { it.parent == folder.id && it.id != folder.id }
            .sortedWith(compareBy<Node> { !it.folder }.thenBy { it.name.lowercase() })
        status.text = "${folder.name} · ${counted(items.size, "item", "itens")}"
        rows.removeAllViews()
        nodes.firstOrNull { it.id == folder.parent && it.id != folder.id }?.let { parent ->
            rows.alphaAdd(alphaButton("Pasta anterior") { open(parent) }, 8)
        }
        for (item in items.take(limit)) {
            rows.alphaAdd(alphaButton(if (item.folder) "Pasta · ${item.name}" else item.name) {
                if (item.folder) open(item)
                else AlertDialog.Builder(this).setTitle(item.name).setNegativeButton("Fechar", null)
                    .setPositiveButton("Abrir no MEGA") { _, _ ->
                        try {
                            share?.let { startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(it.link(item.id)))) }
                        } catch (_: ActivityNotFoundException) {
                            status.text = "Nenhum aplicativo disponível para abrir o arquivo."
                        }
                    }.show()
            }, 8)
        }
        if (items.size > limit) rows.alphaAdd(alphaButton("Carregar mais") { limit += 60; render() }, 8)
    }

    private fun open(folder: Node) { current = folder; limit = 60; render() }

    override fun onDestroy() {
        scope.cancel()
        super.onDestroy()
    }
}
