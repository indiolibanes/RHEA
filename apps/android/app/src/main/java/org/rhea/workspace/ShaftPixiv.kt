package org.rhea.workspace

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import android.os.SystemClock
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import org.json.JSONObject

internal class ShaftAuthorCache(context: Context) : SQLiteOpenHelper(context, "shaft-authors.db", null, 1) {
    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL("CREATE TABLE authors (work TEXT PRIMARY KEY, artist TEXT NOT NULL, name TEXT NOT NULL)")
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) = Unit

    fun known(wanted: Set<String>): MutableMap<String, PixivArtist> {
        return readableDatabase.query("authors", arrayOf("work", "artist", "name"), null, null, null, null, null)
            .use { cursor ->
                buildMap {
                    while (cursor.moveToNext()) {
                        val work = cursor.getString(0)
                        if (work in wanted) put(work, PixivArtist(cursor.getString(1), cursor.getString(2)))
                    }
                }.toMutableMap()
            }
    }

    fun remember(authors: Map<String, PixivArtist>) {
        val db = writableDatabase
        db.beginTransaction()
        try {
            for ((work, author) in authors) {
                val values = ContentValues().apply {
                    put("work", work)
                    put("artist", author.id)
                    put("name", author.name)
                }
                db.insertWithOnConflict("authors", null, values, SQLiteDatabase.CONFLICT_REPLACE)
            }
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }
}

internal data class ShaftLookup(
    val authors: Map<String, PixivArtist>,
    val unavailable: Set<String>,
    val pause: String?,
)

private class PixivPause(message: String, val retryAfter: Long? = null) : IOException(message)

internal suspend fun resolveShaftAuthors(
    context: Context,
    wanted: Set<String>,
    shouldPause: () -> Boolean,
    onProgress: suspend (done: Int, total: Int) -> Unit,
): ShaftLookup = ShaftAuthorCache(context).use { cache ->
    val authors = cache.known(wanted)
    val unavailable = mutableSetOf<String>()
    if (authors.size == wanted.size) return@use ShaftLookup(authors, unavailable, null)
    val prefs = context.getSharedPreferences("shaft", Context.MODE_PRIVATE)
    val deadline = prefs.getLong("retryAfter", 0)
    if (deadline > System.currentTimeMillis()) {
        return@use ShaftLookup(authors, unavailable, "O Pixiv pediu uma pausa. Tente de novo em alguns minutos.")
    }
    var nextRequest = 0L
    var pause: String? = null
    var calls = 0
    onProgress(authors.size, wanted.size)
    for (work in wanted.sortedWith(compareByDescending<String> { it.length }.thenByDescending { it })) {
        currentCoroutineContext().ensureActive()
        if (work in authors) continue
        delay((nextRequest - SystemClock.elapsedRealtime()).coerceAtLeast(0))
        if (shouldPause()) {
            pause = "Consulta pausada. Você pode mover as imagens prontas ou retomar as consultas."
            break
        }
        nextRequest = SystemClock.elapsedRealtime() + 1000
        val resolved = try {
            requestPixivAuthors(work, wanted)
        } catch (error: PixivPause) {
            error.retryAfter?.let { prefs.edit().putLong("retryAfter", it).apply() }
            pause = error.message
            break
        } catch (_: IOException) {
            pause = "A consulta ao Pixiv foi interrompida. Retome para aproveitar a autoria já confirmada."
            break
        } catch (_: org.json.JSONException) {
            pause = "O Pixiv retornou um formato inesperado."
            break
        }
        if (resolved.isEmpty()) {
            unavailable.add(work)
        } else {
            val newAuthors = resolved.filterKeys { it !in authors }
            cache.remember(newAuthors)
            authors.putAll(newAuthors)
            unavailable.removeAll(newAuthors.keys)
        }
        calls++
        if (calls % 5 == 0) onProgress(authors.size + unavailable.size, wanted.size)
    }
    ShaftLookup(authors, unavailable - authors.keys, pause)
}

private fun requestPixivAuthors(work: String, wanted: Set<String>): Map<String, PixivArtist> {
    val connection = URL("https://www.pixiv.net/ajax/illust/$work").openConnection() as HttpURLConnection
    return try {
        connection.instanceFollowRedirects = false
        connection.useCaches = false
        connection.connectTimeout = 15_000
        connection.readTimeout = 15_000
        connection.setRequestProperty("Accept", "application/json")
        connection.setRequestProperty("Referer", "https://www.pixiv.net/artworks/$work")
        connection.setRequestProperty("User-Agent", "RHEA-Shaft-Migration/1.0")
        when (val status = connection.responseCode) {
            200 -> {
                val data = ByteArrayOutputStream()
                connection.inputStream.use { input ->
                    val buffer = ByteArray(8192)
                    while (true) {
                        val size = input.read(buffer)
                        if (size == -1) break
                        if (data.size() + size > 2 * 1024 * 1024) {
                            throw PixivPause("O Pixiv retornou metadados grandes demais.")
                        }
                        data.write(buffer, 0, size)
                    }
                }
                parseShaftAuthors(JSONObject(data.toString("UTF-8")), work, wanted)
            }
            404, 410 -> emptyMap()
            429, 503 -> throw PixivPause("O Pixiv pediu uma pausa (HTTP $status).",
                retryAfter(connection.getHeaderField("Retry-After")))
            else -> throw PixivPause("A consulta ao Pixiv foi pausada (HTTP $status).")
        }
    } finally {
        connection.disconnect()
    }
}

private fun retryAfter(header: String?): Long {
    val now = System.currentTimeMillis()
    val seconds = header?.trim()?.toLongOrNull()
    if (seconds != null) return now + seconds.coerceIn(1, Long.MAX_VALUE / 2000) * 1000
    return runCatching { ZonedDateTime.parse(header, DateTimeFormatter.RFC_1123_DATE_TIME).toInstant().toEpochMilli() }
        .getOrDefault(now + 60_000).coerceAtLeast(now + 1000)
}

internal fun parseShaftAuthors(payload: JSONObject, work: String, wanted: Set<String>): Map<String, PixivArtist> {
    if (payload.opt("error") == true) return emptyMap()
    val body = payload.optJSONObject("body")
    val author = body?.let { artistFromWork(it, work) }
    if (payload.opt("error") != false || body == null || author == null) {
        throw PixivPause("O Pixiv respondeu sem autoria verificável.")
    }
    return buildMap {
        put(work, author)
        val related = body.optJSONObject("userIllusts") ?: return@buildMap
        for (id in related.keys()) {
            if (id in wanted && related.optJSONObject(id)?.let { artistFromWork(it, id) }?.id == author.id) {
                put(id, author)
            }
        }
    }
}

private fun artistFromWork(entry: JSONObject, work: String): PixivArtist? {
    if (entry.optString("id", entry.optString("illustId")) != work) return null
    val id = entry.optString("userId")
    val name = entry.opt("userName") as? String ?: return null
    return if (shaftPixivId.matches(id) && name.isNotBlank()) PixivArtist(id, name) else null
}
