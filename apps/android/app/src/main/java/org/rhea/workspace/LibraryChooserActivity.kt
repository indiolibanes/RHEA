package org.rhea.workspace

import android.app.Activity
import android.content.Intent
import android.os.Bundle

class LibraryChooserActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val body = alphaRoot()
        alphaBack(body)
        body.alphaAdd(alphaTitle("Organizar biblioteca"), 16)
        body.alphaAdd(alphaText("Escolha onde estão as imagens que você quer agrupar por artista.", 15, AlphaPalette.muted), 7)
        body.alphaAdd(alphaButton("Neste aparelho · Shaft", primary = true) {
            startActivity(Intent(this, ShaftMigrationActivity::class.java))
        }, 20)
        body.alphaAdd(alphaButton("Google Drive · Arquivos do Pixiv") {
            startActivity(Intent(this, NativeDriveActivity::class.java).putExtra("organize", true))
        }, 9)
        offerLibraryNotifications()
    }
}
