package org.rhea.workspace

import android.content.Context
import android.net.Uri
import java.io.IOException
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

internal enum class ShaftStage { CHECKING, MOVING }

internal data class ShaftScreenState(
    val stage: ShaftStage? = null,
    val scan: ShaftScan? = null,
    val done: Int = 0,
    val total: Int = 0,
    val pausing: Boolean = false,
    val leaveAfterPause: Boolean = false,
    val notice: String = "",
)

internal class ShaftSession private constructor(private val app: Context) {
    companion object {
        private var shared: ShaftSession? = null
        fun get(context: Context): ShaftSession =
            shared ?: ShaftSession(context.applicationContext).also { shared = it }
    }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val pause = AtomicBoolean()
    private val mutable = MutableStateFlow(ShaftScreenState())
    val state = mutable.asStateFlow()

    fun check(uri: Uri) {
        run(ShaftStage.CHECKING) {
            val scan = ShaftStorage(app, uri).scan(pause::get, ::progress)
            mutable.update { it.copy(scan = scan) }
        }
    }

    fun move(uri: Uri) {
        val scan = mutable.value.scan?.takeIf { it.ready.isNotEmpty() } ?: return
        run(ShaftStage.MOVING) {
            val result = ShaftStorage(app, uri).apply(scan, pause::get, ::progress)
            notice(moveSummary(result.moved, result.conflicts, result.failed, result.paused))
        }
    }

    fun pause(leave: Boolean = false) {
        if (mutable.value.stage == null) return
        pause.set(true)
        mutable.update { it.copy(pausing = true, leaveAfterPause = it.leaveAfterPause || leave) }
    }

    fun notice(message: String) {
        mutable.update { it.copy(notice = message) }
    }

    private fun run(stage: ShaftStage, work: suspend () -> Unit) {
        if (mutable.value.stage != null) return
        val operation = LibraryWork.start(app, "Organizar biblioteca · Shaft", ShaftMigrationActivity::class.java) {
            pause()
        }
        if (operation == null) {
            notice("Não foi possível iniciar. Volte ao app ou aguarde a operação em andamento.")
            return
        }
        pause.set(false)
        mutable.value = ShaftScreenState(stage = stage)
        scope.launch {
            try {
                work()
            } catch (error: CancellationException) {
                throw error
            } catch (_: SecurityException) {
                notice("Selecione Pictures novamente para permitir a leitura e a gravação.")
            } catch (error: IllegalArgumentException) {
                notice(error.message ?: "Verifique a pasta selecionada.")
            } catch (error: IOException) {
                notice(error.message ?: "A operação foi interrompida. Verifique a pasta para retomar.")
            } catch (_: Exception) {
                notice("A operação foi interrompida. Verifique a pasta para retomar.")
            } finally {
                mutable.update { it.copy(stage = null, pausing = false) }
                LibraryWork.finish(operation)
            }
        }
    }

    private fun progress(done: Int, total: Int) {
        mutable.update { it.copy(done = done, total = total) }
    }

    fun acknowledgeLeave() {
        mutable.update { it.copy(leaveAfterPause = false) }
    }
}
