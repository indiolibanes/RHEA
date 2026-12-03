package org.rhea.workspace

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test

class AlphaWorkspaceTest {
    @Test
    fun normalizesUserWorkspaceAndKeepsOnlyTheOrigin() {
        val workspace = requireNotNull(AlphaWorkspace.fromInput(" RHEA.example:8443/rhea/arquivos#recents "))
        assertEquals("rhea.example:8443", workspace.label)
        assertEquals("https://rhea.example:8443/rhea#assistente", workspace.url(AlphaDestination.ASSISTANTS))
        assertNotNull(AlphaWorkspace.fromInput("https://rhea.example/rhea/"))
        assertNotNull(AlphaWorkspace.fromInput("https://rhea.example"))
    }

    @Test
    fun rejectsServerEndpointsAndUnsafeUrls() {
        for (url in listOf("http://rhea.example", "https://user:pass@rhea.example", "https://rhea.example/mcp",
            "https://rhea.example/api/rhea/status", "https://rhea.example/rhea?token=test",
            "https://rhea.example/rhea/../elsewhere", "file:///rhea", "https://rhea.example\\@elsewhere/",
            "https://rhea.example:99999", "https:///rhea")) {
            assertNull("Accepted invalid workspace: $url", AlphaWorkspace.fromInput(url))
        }
    }

    @Test
    fun routesEveryModuleToItsCanonicalMobilePage() {
        val workspace = requireNotNull(AlphaWorkspace.fromInput("rhea.example"))
        val expected = listOf("/rhea", "/rhea/arquivos", "/rhea#enviar", "/rhea#armazenamento",
            "/rhea#assistente", "/rhea/image-catalog", "/rhea/iris", "/rhea/mega", "/rhea/library")
        assertEquals(expected.map { "https://rhea.example$it" },
            AlphaDestination.entries.map(workspace::url))
    }
}
