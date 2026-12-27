package dev.atarasy.prototype

import java.io.File
import java.io.FileOutputStream
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.util.concurrent.CancellationException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext

enum class MemberLeavePhase { IDLE, CHECKING_STATUS, BLOCKED, READY, SIGNING, DONE, FAILED, LOCAL_CLEANUP_PENDING }
data class MemberLeaveState(
    val phase: MemberLeavePhase = MemberLeavePhase.IDLE,
    val notice: String = "",
    val blockers: List<MemberLeaveBlocker> = emptyList(),
    val result: MemberLeft? = null,
)

/** Persists only the household from a validated receipt; the retry never calls the host. */
class MemberLocalDeletionJournal(directory: File, environment: MemberEnvironment, private val cipher: EnvelopeCipher) {
    private val scope = MemberPrivateNodeCodec.scope(environment, "")
    private val file = File(directory, "$scope.pending")
    private val authenticatedData = "atarasy.android-local-deletion.1\n$scope".toByteArray()

    fun load(): String? {
        if (!file.exists()) return null
        if (!file.isFile || file.length() !in 1..8192) throw MemberFailure.Storage
        val household = cipher.open(file.readBytes(), authenticatedData)
        if (household.size !in 1..2048) throw MemberFailure.Storage
        return household.decodeToString(throwOnInvalidSequence = true)
    }

    fun save(household: String) {
        val parent = file.parentFile ?: throw MemberFailure.Storage
        if (!parent.isDirectory && !parent.mkdirs()) throw MemberFailure.Storage
        val data = household.toByteArray()
        if (data.size !in 1..2048) throw MemberFailure.Storage
        val temporary = Files.createTempFile(parent.toPath(), ".$scope.", ".tmp")
        try {
            FileOutputStream(temporary.toFile()).use { it.write(cipher.seal(data, authenticatedData)); it.fd.sync() }
            Files.move(temporary, file.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
        } finally {
            Files.deleteIfExists(temporary)
        }
    }

    fun clear() { Files.deleteIfExists(file.toPath()) }
}

/**
 * §14.3. Loads what would block deletion, then signs and submits the deletion itself. The
 * `state` this class holds is only for its own re-entrancy checks (`deleteAccount` refuses to
 * run outside `READY`); callers read the state each action returns, the way
 * `MemberHostMoveFlow` is driven from its screen.
 */
class MemberLeaveFlow(
    private val service: MemberLeaveService,
    private val sessions: MemberSessionClient,
    private val privateNode: MemberPrivateNode,
    private val passkeys: PasskeyAuthorizer,
    /** §14.3. The device's own journal, cleared when the account is deleted. */
    private val operations: MemberOperationStore? = null,
    private val removeRecoveryMaterial: (String) -> Unit = {},
    private val deletionJournal: MemberLocalDeletionJournal? = null,
) {
    var state = MemberLeaveState(); private set
    private var session: MemberSessionInfo? = null
    private var pendingHousehold: String? = null

    init {
        try {
            pendingHousehold = deletionJournal?.load()
            if (pendingHousehold != null) state = pendingState()
        } catch (_: Exception) {
            state = pendingState()
        }
    }

    fun setSession(value: MemberSessionInfo?) {
        if (state.phase == MemberLeavePhase.LOCAL_CLEANUP_PENDING) return
        if (session != value && state.phase != MemberLeavePhase.SIGNING) state = MemberLeaveState()
        session = value
    }

    fun canAuthenticate() = state.phase != MemberLeavePhase.LOCAL_CLEANUP_PENDING && state.phase != MemberLeavePhase.SIGNING

    /** Loads what would block deletion right now. Call when the deletion screen opens, and
     * again after a blocker is resolved elsewhere. */
    suspend fun refreshStatus(): MemberLeaveState {
        val current = session ?: return state
        if (state.phase == MemberLeavePhase.SIGNING) return state
        state = state.copy(phase = MemberLeavePhase.CHECKING_STATUS, notice = "", blockers = emptyList())
        val refreshed = try {
            val status = service.status()
            if (status.blockers.isEmpty()) state.copy(phase = MemberLeavePhase.READY)
            else state.copy(phase = MemberLeavePhase.BLOCKED, blockers = status.blockers)
        } catch (_: Exception) {
            state.copy(phase = MemberLeavePhase.FAILED, notice = "Account status could not be checked. Try again.")
        }
        if (session == current && state.phase == MemberLeavePhase.CHECKING_STATUS) state = refreshed
        return state
    }

    /** Starts local cleanup only after a validated host receipt. */
    suspend fun deleteAccount(): MemberLeaveState {
        val current = session ?: return state
        if (state.phase != MemberLeavePhase.READY) return state
        state = state.copy(phase = MemberLeavePhase.SIGNING, notice = "")
        try {
            val prepared = service.prepare()
            if (session != current || prepared.household != current.household) throw MemberFailure.ScopeMismatch
            val response = authenticate(prepared.publicKeyJson)
            withContext(NonCancellable) {
                val result = try { service.submit(prepared, response) }
                catch (failure: MemberLeaveLocalSessionException) { failure.receipt }
                session = null
                pendingHousehold = result.household
                state = pendingState(result)
                clearDeletedAccount(result.household)
            }
        } catch (failure: MemberLeaveBlockedException) {
            state = state.copy(phase = MemberLeavePhase.BLOCKED, blockers = failure.blockers, notice = "Something is still in progress, so your account was not deleted. Finish the items below, then try again.")
        } catch (failure: CancellationException) {
            if (state.phase == MemberLeavePhase.SIGNING) {
                state = state.copy(phase = MemberLeavePhase.READY, notice = "Passkey confirmation was cancelled. Your account was not deleted.")
            }
        } catch (_: Exception) {
            state = state.copy(phase = MemberLeavePhase.FAILED, notice = "The deletion result is unconfirmed. Do not repeat this request. Refresh account status before trying again.")
        }
        return state
    }

    suspend fun retryLocalAccountDeletion(): MemberLeaveState = withContext(NonCancellable) {
        if (state.phase != MemberLeavePhase.LOCAL_CLEANUP_PENDING) return@withContext state
        try {
            val household = pendingHousehold ?: deletionJournal?.load()
            if (household != null) clearDeletedAccount(household)
            else state = MemberLeaveState()
        } catch (_: Exception) {
            state = pendingState(state.result)
        }
        state
    }

    private fun pendingState(receipt: MemberLeft? = null) = MemberLeaveState(
        MemberLeavePhase.LOCAL_CLEANUP_PENDING,
        "Your host confirmed the deletion. Cleanup on this device is pending.",
        result = receipt,
    )

    private suspend fun clearDeletedAccount(household: String) {
        if (clearingLocalData) return
        clearingLocalData = true
        try {
            val steps = listOf<suspend () -> Unit>(
                { deletionJournal?.save(household) },
                { sessions.removeDeletedSession(household) },
                { privateNode.removeAccountKey(household) },
                { operations?.removeAll(household) },
                { removeRecoveryMaterial(household) },
            )
            var failed = false
            for (step in steps) {
                try { step() } catch (_: Exception) { failed = true }
            }
            if (!failed) {
                try { deletionJournal?.clear() } catch (_: Exception) { failed = true }
            }
            if (!failed) {
                pendingHousehold = null
                state = state.copy(phase = MemberLeavePhase.DONE, notice = "Your host confirmed the deletion and this app cleared its local account data.")
            }
        } finally {
            clearingLocalData = false
        }
    }
    private var clearingLocalData = false

    private suspend fun authenticate(publicKeyJson: String): String = when (val result = passkeys.authenticate(publicKeyJson)) {
        is PasskeyResult.Completed -> result.responseJson
        PasskeyResult.Cancelled -> throw CancellationException()
        PasskeyResult.Unavailable -> throw MemberFailure.Unavailable
        is PasskeyResult.Failed -> throw MemberFailure.Unavailable
    }
}
