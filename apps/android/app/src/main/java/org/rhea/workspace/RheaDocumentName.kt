package org.rhea.workspace

internal fun cleanDocumentName(value: String): String =
    value.replace(Regex("[\\x00-\\x1f\\x7f/\\\\\\u202a-\\u202e\\u2066-\\u2069]"), "_")
        .trim().take(150).trimEnd { Character.isHighSurrogate(it) }
        .takeUnless { it.isBlank() || it == "." || it == ".." } ?: "arquivo"
