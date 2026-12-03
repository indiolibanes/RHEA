package org.rhea.workspace

import java.util.Base64
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class NativeMegaTest {
    @Test fun recognizesSupportedFolderUrlsAndRejectsOtherHosts() {
        val key = "AAECAwQFBgcICQoLDA0ODw"
        assertEquals(MegaShare("AAAAAAAA", key), megaShare("https://mega.nz/folder/AAAAAAAA#$key"))
        assertEquals(MegaShare("AAAAAAAA", key), megaShare("https://mega.nz/#F!AAAAAAAA!$key"))
        assertNull(megaShare("https://mega.nz.example/folder/AAAAAAAA#$key"))
        assertNull(megaShare("https://mega.nz/folder/AAAAAAAA"))
    }

    @Test fun decryptsFolderAndFileAttributesFromMobileWebFixtures() {
        val decoder = Base64.getUrlDecoder()
        val key = decoder.decode("AAECAwQFBgcICQoLDA0ODw")
        val folder = megaAttributes(key, decoder.decode("vYYv-5etL7j4uJH2Ay82yw"),
            decoder.decode("jRcM0AcWMGvqAlsawV8m__b8M92asuuvI-wnWzOARyU"))
        val file = megaAttributes(key, decoder.decode("waeroaI6lAZYB6CMyO7QbupeYa6BZ8qgWGOI65p8t1U"),
            decoder.decode("WdV0a8IabllM_3IoL-QiFcVilMoyi20uO20sOss7oeenxObY7DPWbOD5RUjsFu23"))
        assertTrue(folder.orEmpty().contains("Mídia"))
        assertTrue(file.orEmpty().contains("<b>Vídeo de teste</b>.mp4"))
    }
}
