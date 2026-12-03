package org.rhea.workspace

import android.content.Context
import android.net.Uri
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URI
import java.net.URLEncoder
import java.security.KeyStore
import java.security.MessageDigest
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import org.json.JSONObject

internal const val accessReturn = "org.rhea.workspace:/oauth/callback"

internal class NativeApiError(val status: Int, message: String) : IOException(message)

internal fun configuredWorkspace(context: Context): AlphaWorkspace? =
    AlphaWorkspace.fromInput(context.getSharedPreferences("alpha-workspace", Context.MODE_PRIVATE)
        .getString("origin", null) ?: context.getString(R.string.rhea_workspace_default))

internal class NativeAccess(context: Context, private val workspace: AlphaWorkspace) {
    private val origin = workspace.origin.toASCIIString()
    private val resource = "$origin/api/rhea/mobile-drive"
    private val vault = AccessVault(context, origin)

    suspend fun loginUrl(): Uri = withContext(Dispatchers.IO) {
        val metadata = http("$origin/.well-known/oauth-authorization-server", method = "GET")
        val issuer = safeEndpoint(metadata.getString("issuer"))
        require(issuer.rawQuery == null)
        val authorization = providerEndpoint(metadata.getString("authorization_endpoint"), issuer)
        val tokenEndpoint = providerEndpoint(metadata.getString("token_endpoint"), issuer)
        val register = providerEndpoint(metadata.getString("registration_endpoint"), issuer)
        val registration = JSONObject().put("client_name", "RHEA Android")
            .put("redirect_uris", org.json.JSONArray(listOf(accessReturn)))
            .put("grant_types", org.json.JSONArray(listOf("authorization_code", "refresh_token")))
            .put("response_types", org.json.JSONArray(listOf("code")))
            .put("token_endpoint_auth_method", "none")
        val client = http(register, method = "POST", data = registration.toString(), type = "application/json")
            .getString("client_id")
        require(client.isNotBlank() && client.length <= 512)
        val verifier = random()
        val state = random()
        val challenge = base64(MessageDigest.getInstance("SHA-256").digest(verifier.toByteArray(Charsets.UTF_8)))
        vault.write("pending", JSONObject().put("state", state).put("verifier", verifier)
            .put("client", client).put("token", tokenEndpoint).put("until", now() + 600))
        Uri.parse(authorization).buildUpon()
            .appendQueryParameter("response_type", "code")
            .appendQueryParameter("client_id", client)
            .appendQueryParameter("redirect_uri", accessReturn)
            .appendQueryParameter("resource", resource)
            .appendQueryParameter("state", state)
            .appendQueryParameter("code_challenge", challenge)
            .appendQueryParameter("code_challenge_method", "S256")
            .build()
    }

    suspend fun complete(returned: Uri) = withContext(Dispatchers.IO) {
        val pending = vault.read("pending") ?: throw IOException("A autorização expirou. Entre novamente.")
        require(returned.scheme == "org.rhea.workspace" && returned.authority == null && returned.path == "/oauth/callback")
        val states = returned.getQueryParameters("state")
        if (pending.getLong("until") <= now() || states.singleOrNull() != pending.getString("state")) {
            throw IOException("O retorno de autorização não corresponde à sessão atual.")
        }
        val code = returned.getQueryParameters("code").singleOrNull()?.takeIf { it.isNotBlank() && it.length <= 2048 }
            ?: throw IOException("O acesso ao workspace não foi autorizado.")
        vault.write("pending", null)
        tokenRequest(pending, mapOf(
            "grant_type" to "authorization_code", "code" to code,
            "code_verifier" to pending.getString("verifier"), "redirect_uri" to accessReturn,
        ))
    }

    suspend fun isConnected(): Boolean = withContext(Dispatchers.IO) { vault.read("token") != null }

    suspend fun clear() = withContext(Dispatchers.IO) {
        renewal.withLock { vault.write("token", null) }
    }

    suspend fun request(path: String, data: JSONObject? = null, extras: Map<String, String> = emptyMap()): JSONObject =
        withContext(Dispatchers.IO) {
            http(apiTarget(path), if (data == null) "GET" else "POST", data = data?.toString(),
                type = "application/json", bearer = accessToken(), originHeader = origin, extras = extras)
        }

    suspend fun uploadChunk(path: String, bytes: ByteArray, extras: Map<String, String>): JSONObject =
        withContext(Dispatchers.IO) {
            http(apiTarget(path), "PUT", type = "application/octet-stream",
                bearer = accessToken(), originHeader = origin, extras = extras, rawBytes = bytes)
        }

    suspend fun download(path: String, account: String, consume: (InputStream) -> Unit) =
        withContext(Dispatchers.IO) {
            val connection = URI(apiTarget(path)).toURL().openConnection() as HttpURLConnection
            try {
                connection.instanceFollowRedirects = false
                connection.connectTimeout = 15_000
                connection.readTimeout = 35_000
                connection.setRequestProperty("Origin", origin)
                connection.setRequestProperty("Authorization", "Bearer " + accessToken())
                connection.setRequestProperty("X-Rhea-Account", account)
                val status = connection.responseCode
                if (status != 200) throw NativeApiError(status, "O Drive não disponibilizou este arquivo.")
                connection.inputStream.use(consume)
            } finally {
                connection.disconnect()
            }
        }

    private fun apiTarget(path: String): String {
        require(path.startsWith("/api/rhea/") && !path.startsWith("//") && !path.contains('#'))
        val target = URI.create(origin + path)
        require(originOf(target) == origin && target.normalize() == target)
        return target.toASCIIString()
    }

    private suspend fun accessToken(): String = renewal.withLock {
            val present = vault.read("token") ?: throw NativeApiError(401, "Entre no workspace para continuar.")
            if (present.getLong("until") > now() + 20) present.getString("access")
            else {
                val refresh = present.optString("refresh")
                if (refresh.isBlank()) throw NativeApiError(401, "Sua sessão expirou. Entre novamente.")
                try {
                    tokenRequest(present, mapOf("grant_type" to "refresh_token", "refresh_token" to refresh))
                } catch (failure: NativeApiError) {
                    if (failure.status !in listOf(400, 401, 403)) throw failure
                    vault.write("token", null)
                    throw NativeApiError(401, "Sua sessão expirou. Entre novamente.")
                }
            }
        }

    private fun tokenRequest(client: JSONObject, fields: Map<String, String>): String {
        val endpoint = safeEndpoint(client.getString("token")).toASCIIString()
        val parameters = fields + mapOf("client_id" to client.getString("client"), "resource" to resource)
        val response = http(endpoint, "POST", parameters.entries.joinToString("&") { (key, value) ->
            URLEncoder.encode(key, "UTF-8") + "=" + URLEncoder.encode(value, "UTF-8")
        }, "application/x-www-form-urlencoded")
        val access = response.getString("access_token")
        require(access.isNotBlank() && access.length <= 8192 && access.none(Char::isWhitespace))
        require(response.optString("token_type", "Bearer").equals("Bearer", ignoreCase = true))
        val expires = response.optLong("expires_in", 900).coerceIn(30, 86_400)
        vault.write("token", JSONObject().put("access", access).put("until", now() + expires)
            .put("refresh", response.optString("refresh_token").ifBlank { client.optString("refresh") })
            .put("client", client.getString("client")).put("token", endpoint))
        return access
    }

    private fun providerEndpoint(raw: String, issuer: URI): String {
        val endpoint = safeEndpoint(raw)
        require(originOf(endpoint) == origin || originOf(endpoint) == originOf(issuer))
        return endpoint.toASCIIString()
    }

    private fun safeEndpoint(raw: String): URI {
        val endpoint = URI(raw)
        val host = requireNotNull(endpoint.host)
        require(endpoint.scheme == "https" && endpoint.rawUserInfo == null && endpoint.rawFragment == null)
        require(originOf(endpoint) == origin || (host.endsWith(".cloudflareaccess.com") && endpoint.port == -1))
        return endpoint
    }

    private fun http(url: String, method: String, data: String? = null, type: String = "application/json",
        bearer: String? = null, originHeader: String? = null, extras: Map<String, String> = emptyMap(),
        rawBytes: ByteArray? = null): JSONObject {
        val connection = URI(url).toURL().openConnection() as HttpURLConnection
        try {
            connection.requestMethod = method
            connection.instanceFollowRedirects = false
            connection.connectTimeout = 15_000
            connection.readTimeout = 35_000
            connection.setRequestProperty("Accept", "application/json")
            bearer?.let { connection.setRequestProperty("Authorization", "Bearer $it") }
            originHeader?.let { connection.setRequestProperty("Origin", it) }
            for ((name, value) in extras) connection.setRequestProperty(name, value)
            if (rawBytes != null) {
                connection.doOutput = true
                connection.setFixedLengthStreamingMode(rawBytes.size)
                connection.setRequestProperty("Content-Type", type)
                connection.outputStream.use { it.write(rawBytes) }
            } else if (data != null) {
                connection.doOutput = true
                connection.setRequestProperty("Content-Type", type)
                connection.outputStream.use { it.write(data.toByteArray(Charsets.UTF_8)) }
            }
            val status = connection.responseCode
            if (status in 300..399) throw NativeApiError(401, "Habilite a autenticação nativa no Cloudflare Access deste workspace.")
            val dataStream = if (status in 200..299) connection.inputStream else connection.errorStream
            val response = dataStream?.bufferedReader(Charsets.UTF_8)?.use { reader ->
                val chars = CharArray(4096)
                val result = StringBuilder()
                while (true) {
                    val count = reader.read(chars)
                    if (count < 0) break
                    if (result.length + count > 512 * 1024) throw IOException("Resposta do workspace extensa demais.")
                    result.append(chars, 0, count)
                }
                runCatching { JSONObject(result.toString()) }.getOrNull()
            }
            if (status !in 200..299) {
                throw NativeApiError(status, response?.optString("error")?.takeIf { it.isNotBlank() && it.length <= 240 }
                    ?: "O workspace recusou a operação (HTTP $status).")
            }
            return response ?: throw IOException("O workspace não retornou uma resposta JSON válida.")
        } finally {
            connection.disconnect()
        }
    }

    private fun random(): String = base64(ByteArray(32).also { SecureRandom().nextBytes(it) })
    private fun now(): Long = System.currentTimeMillis() / 1000
    private fun originOf(uri: URI): String = URI("https", null, uri.host, uri.port, null, null, null).toASCIIString()

    private companion object { val renewal = Mutex() }
}

private fun base64(value: ByteArray): String =
    Base64.encodeToString(value, Base64.URL_SAFE or Base64.NO_PADDING or Base64.NO_WRAP)

private class AccessVault(context: Context, origin: String) {
    private val settings = context.getSharedPreferences("native-access", Context.MODE_PRIVATE)
    private val prefix = base64(MessageDigest.getInstance("SHA-256").digest(origin.toByteArray(Charsets.UTF_8)))

    fun read(name: String): JSONObject? {
        val encoded = settings.getString("$prefix:$name", null) ?: return null
        return runCatching {
            val bytes = Base64.decode(encoded, Base64.URL_SAFE)
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, bytes, 0, 12))
            cipher.updateAAD("$prefix:$name".toByteArray(Charsets.UTF_8))
            JSONObject(String(cipher.doFinal(bytes, 12, bytes.size - 12), Charsets.UTF_8))
        }.getOrNull()
    }

    fun write(name: String, value: JSONObject?) {
        val setting = "$prefix:$name"
        if (value == null) {
            settings.edit().remove(setting).commit()
            return
        }
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key())
        cipher.updateAAD(setting.toByteArray(Charsets.UTF_8))
        val data = cipher.iv + cipher.doFinal(value.toString().toByteArray(Charsets.UTF_8))
        check(settings.edit().putString(setting, base64(data)).commit())
    }

    private fun key(): SecretKey = synchronized(AccessVault::class.java) {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (store.getKey("rhea-native-access", null) as? SecretKey) ?: KeyGenerator
            .getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").run {
                init(KeyGenParameterSpec.Builder("rhea-native-access", KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build())
                generateKey()
            }
    }
}
