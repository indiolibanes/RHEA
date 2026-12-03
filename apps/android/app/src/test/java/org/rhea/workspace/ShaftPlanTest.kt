package org.rhea.workspace

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ShaftPlanTest {
    @Test
    fun keepsCameraNamesOutOfPixivLookupWithoutRejectingValidShaftNames() {
        for (name in listOf("IMG_20240131.jpg", "PXL_20240131_132005123.jpg", "Screenshot_20240131-132005.png",
            "DSC_20240131.JPG")) {
            assertNull(name, artworkId(name))
        }
        assertEquals("20240131", artworkId("20240131.jpg"))
        assertEquals("12345678", artworkId("IMG 12345678 p1.jpg"))
        assertEquals("12345678", artworkId("Camera study 12345678.jpg"))
    }

    @Test
    fun acceptsShaftNamesAndPages() {
        for (name in listOf("作品 12345678 p0.jpg", "作品 12345678 p1.png", "_12345678.JPG", "12345678_p0.webp")) {
            assertEquals("12345678", artworkId(name))
        }
        assertNull(artworkId("Título.jpg"))
        assertNull(artworkId("Titulo 12345678.txt"))
    }

    @Test
    fun usesExistingArtistIdAndKeepsOccupiedOrUncertainFilesAtSource() {
        val names = listOf("作品 12345678 p0.jpg", "作品 12345678 p1.jpg", "Outro 12345679.png",
            "Obra 12345680.png", "Obra 12345681.png", "Obra 12345682.png", "sem ID.jpg")
        val index = ShaftIndex(
            mapOf("42" to listOf("Antigo nome (42)"), "99" to listOf("Artista (99)", "Outro nome (99)")),
            mapOf("Antigo nome (42)" to setOf("作品 12345678 p0.jpg")),
            mapOf("12345678" to setOf("42"), "12345680" to setOf("99")),
        )
        val plan = planShaftFiles(names, index,
            mapOf("12345679" to PixivArtist("42", "Novo nome")), setOf("12345681"))
        assertEquals(listOf(
            ShaftDisposition.COLLISION, ShaftDisposition.READY, ShaftDisposition.READY, ShaftDisposition.AMBIGUOUS,
            ShaftDisposition.UNAVAILABLE, ShaftDisposition.PENDING, ShaftDisposition.NO_ID),
            plan.map(ShaftEntry::disposition))
        assertEquals("Antigo nome (42)", plan[1].folder)
        assertEquals("Antigo nome (42)", plan[2].folder)
    }

    @Test
    fun groups7200SyntheticImageNamesWithoutRenaming() {
        val works = 2400
        val names = (0 until works).flatMap { work ->
            (0..2).map { page -> "作品 ${90000000 + work} p$page.png" }
        }
        val authors = (0 until works).associate { work ->
            (90000000 + work).toString() to PixivArtist((1000 + work % 120).toString(), "作者 ${work % 120}")
        }
        val plan = planShaftFiles(names, ShaftIndex(emptyMap(), emptyMap(), emptyMap()), authors, emptySet())
        assertEquals(7200, plan.count { it.disposition == ShaftDisposition.READY })
        assertEquals(120, plan.map(ShaftEntry::folder).distinct().size)
        assertEquals(names, plan.map(ShaftEntry::name))
        assertEquals("作者 0 (1000)", plan[2].folder)
    }

    @Test
    fun refusesCaseOnlyClashesAndSanitizesNewArtistFolders() {
        val names = listOf("Print 12345678.jpg", "print 12345678.JPG")
        val plan = planShaftFiles(names, ShaftIndex(emptyMap(), emptyMap(), emptyMap()),
            mapOf("12345678" to PixivArtist("42", "Auteur / : Studio")), emptySet())
        assertEquals(listOf(ShaftDisposition.COLLISION, ShaftDisposition.COLLISION), plan.map(ShaftEntry::disposition))
        assertEquals("Auteur _ _ Studio (42)", plan.first().folder)
    }
}
