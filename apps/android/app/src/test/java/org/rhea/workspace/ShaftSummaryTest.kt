package org.rhea.workspace

import org.junit.Assert.assertEquals
import org.junit.Test

class ShaftSummaryTest {
    @Test
    fun usesSingularAndPortugueseGrouping() {
        assertEquals("1 imagem", images(1))
        assertEquals("0 imagens", images(0))
        assertEquals("7.200 imagens", images(7200))
        assertEquals("1 imagem movida. 1 conflito ignorado. O Android não moveu 2 imagens.", moveSummary(1, 1, 2, false))
    }

    @Test
    fun pausedMoveKeepsItsCount() {
        assertEquals("Movimentação pausada. 40 imagens movidas. Verifique a pasta para retomar.", moveSummary(40, 0, 0, true))
    }

    @Test
    fun previewListsOnlyReadyFilesByFolder() {
        val entries = listOf(
            ShaftEntry("b.png", "zeta (2)", ShaftDisposition.READY),
            ShaftEntry("a.png", "Alfa (1)", ShaftDisposition.READY),
            ShaftEntry("c.png", "Alfa (1)", ShaftDisposition.COLLISION),
            ShaftEntry("d.png", null, ShaftDisposition.PENDING),
        )
        assertEquals(listOf("Alfa (1)" to listOf("a.png"), "zeta (2)" to listOf("b.png")), previewFolders(entries))
    }
}
