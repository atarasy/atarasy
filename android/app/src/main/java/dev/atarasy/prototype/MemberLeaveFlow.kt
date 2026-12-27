package dev.atarasy.prototype

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.withContext
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

enum class MemberLeavePhase { IDLE, CHECKING_STATUS, BLOCKED, READY, SIGNING, DONE, FAILED }
data class MemberLeaveState(
    val phase: MemberLeavePhase = MemberLeavePhase.IDLE,
    val notice: String = "",
    val blockers: List<MemberLeaveBlocker> = emptyList(),
    val result: MemberLeft? = null,
    val confirmedHousehold: String? = result?.household,
)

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
    private val forgetRecovery: (String) -> Unit = {},
    private val cleanupJournal: MemberCleanupJournal? = null,
    private val cleanupEnvironment: MemberEnvironment? = null,
    private val confirmAfterRestart: Boolean = false,
) {
    var state = MemberLeaveState(); private set
    private var session: MemberSessionInfo? = null
    private var pendingCleanupInMemory: String? = null
    private val lifecycleMutex = Mutex()
    private val confirmationJournal = cleanupJournal as? MemberLeaveConfirmationJournal

    fun setSession(value: MemberSessionInfo?) {
        session = value
        if (value == null) state = MemberLeaveState()
    }

    /** Loads what would block deletion right now. Call when the deletion screen opens, and
     * again after a blocker is resolved elsewhere. */
    suspend fun refreshStatus(): MemberLeaveState = lifecycleMutex.withLock {
        if (session == null) return@withLock state
        if (confirmationJournal != null && !finishPendingCleanup()) return@withLock state
        if (session == null) return@withLock state
        state = state.copy(phase = MemberLeavePhase.CHECKING_STATUS, notice = "", blockers = emptyList())
        state = try {
            val status = service.status()
            if (status.blockers.isEmpty()) state.copy(phase = MemberLeavePhase.READY)
            else state.copy(phase = MemberLeavePhase.BLOCKED, blockers = status.blockers)
        } catch (_: Exception) {
            state.copy(phase = MemberLeavePhase.FAILED, notice = "Account status could not be checked. Try again.")
        }
        state
    }

    /**
     * Prepares a fresh review, signs it with the passkey, and submits it. On success this
     * clears the saved session and local member state the way sign-out does:
     * `MemberLeaveService.submit` has validated the receipt and attempted to clear the matching
     * saved session. The flow then removes the remaining protected data for that household.
     *
     * No refresh teardown is issued first: the server deletes the household's push
     * subscription with the account, and switching it off before deleting would leave it off
     * if the deletion were then cancelled or refused. A blocker that appeared since the last
     * status check returns the flow to `BLOCKED` instead of failing outright.
     */
    suspend fun deleteAccount(): MemberLeaveState = lifecycleMutex.withLock {
        if (session == null || state.phase != MemberLeavePhase.READY) return@withLock state
        state = state.copy(phase = MemberLeavePhase.SIGNING, notice = "")
        var submitted = false
        var confirmation: MemberLeaveConfirmation? = null
        state = try {
            if (confirmAfterRestart && !finishPendingCleanup()) throw MemberFailure.CleanupPending
            if (session == null) return@withLock state
            val capability = if (confirmAfterRestart) MemberLeaveWire.newCapability() else null
            val prepared = service.prepare(capability?.let(Canonical::challenge))
            val response = authenticate(prepared.publicKeyJson)
            if (capability != null) {
                val journal = confirmationJournal ?: throw MemberFailure.Storage
                val environment = cleanupEnvironment ?: throw MemberFailure.Storage
                val record = MemberLeaveConfirmation(prepared.household, prepared.credentialId, prepared.id, capability)
                journal.saveLeaveConfirmation(environment, record)
                confirmation = record
            }
            submitted = true
            val result = try { service.submit(prepared, response) }
            catch (failure: MemberLeaveLocalCleanupException) {
                failure.confirmed
            }
            // Finish device cleanup once the host has confirmed deletion.
            val localCleanup = withContext(NonCancellable) {
                pendingCleanupInMemory = result.household
                persistConfirmedScope(result.household)
                eraseLocalAccount(result.household).also {
                    if (it) pendingCleanupInMemory = null
                }
            }
            session = null
            MemberLeaveState(
                MemberLeavePhase.DONE,
                if (localCleanup) "The host deleted your account. This device is signed out."
                else "The host deleted your account. Some saved data on this device could not be removed.",
                emptyList(),
                result,
            )
        } catch (failure: MemberLeaveBlockedException) {
            val environment = cleanupEnvironment
            val record = confirmation
            if (environment != null && record != null) {
                runCatching { confirmationJournal?.forgetLeaveConfirmation(environment, record.preparation) }
            }
            state.copy(phase = MemberLeavePhase.BLOCKED, blockers = failure.blockers, notice = "Something is still in progress, so your account was not deleted. Finish the items below, then try again.")
        } catch (failure: CancellationException) {
            if (submitted) state.copy(phase = MemberLeavePhase.FAILED, notice = "Account deletion was interrupted. Check the account status before trying again.")
            else state.copy(phase = MemberLeavePhase.READY, notice = "Passkey confirmation was cancelled. Your account was not deleted.")
        } catch (_: Exception) {
            val notice = if (submitted) "The deletion result is unconfirmed. Refresh account status before trying again."
                else "Account deletion was not submitted. Refresh account status and try again."
            state.copy(phase = MemberLeavePhase.FAILED, notice = notice)
        }
        state
    }

    suspend fun retryPendingCleanup(): Boolean = lifecycleMutex.withLock { finishPendingCleanup() }

    suspend fun authenticateIfClean(action: suspend () -> MemberAuthenticationResult): MemberAuthenticationResult = lifecycleMutex.withLock {
        if (finishPendingCleanup()) action()
        else MemberAuthenticationResult.Failed(MemberFailure.CleanupPending)
    }

    private suspend fun finishPendingCleanup(): Boolean {
        val confirmed = pendingCleanupInMemory
        val persisted = runCatching {
            if (cleanupJournal != null && cleanupEnvironment != null) cleanupJournal.pendingCleanup(cleanupEnvironment) else null
        }
        val stored = persisted.getOrNull()
        for (household in listOfNotNull(stored, confirmed).distinct()) {
            if (household == confirmed && stored != confirmed) persistConfirmedScope(household)
            if (!eraseLocalAccount(household)) return false
            if (pendingCleanupInMemory == household) pendingCleanupInMemory = null
        }
        if (!persisted.isSuccess && confirmed == null) return false
        val environment = cleanupEnvironment ?: return true
        val records = try { confirmationJournal?.pendingLeaveConfirmations(environment).orEmpty() }
        catch (_: MemberFailure.Storage) { return false }
        val outcomes = coroutineScope {
            records.map { record ->
                async {
                    val outcome = try { service.outcome(record) }
                    catch (_: MemberFailure) { MemberLeaveOutcome.UNKNOWN }
                    record to outcome
                }
            }.awaitAll()
        }
        val confirmedHouseholds = outcomes.filter { it.second == MemberLeaveOutcome.COMMITTED }
            .map { it.first.household }.distinct()
        return withContext(NonCancellable) {
            for (household in confirmedHouseholds) {
                pendingCleanupInMemory = household
                persistConfirmedScope(household)
                val complete = eraseLocalAccount(household)
                if (complete) pendingCleanupInMemory = null
                if (session?.household == household) {
                    session = null
                    state = MemberLeaveState(
                        MemberLeavePhase.DONE,
                        if (complete) "The host deleted your account. This device is signed out."
                        else "The host deleted your account. Some saved data on this device could not be removed.",
                        confirmedHousehold = household,
                    )
                }
                if (!complete) return@withContext false
            }
            try {
                for ((record, outcome) in outcomes) {
                    if (outcome == MemberLeaveOutcome.REFUSED) {
                        confirmationJournal?.forgetLeaveConfirmation(environment, record.preparation)
                    }
                }
            } catch (_: MemberFailure.Storage) {
                return@withContext false
            }
            true
        }
    }

    private fun persistConfirmedScope(household: String) {
        if (cleanupJournal != null && cleanupEnvironment != null) {
            try { cleanupJournal.recordCleanup(cleanupEnvironment, household) }
            catch (_: Exception) { /* Continue cleanup and retain the in-memory scope. */ }
        }
    }

    private suspend fun eraseLocalAccount(household: String): Boolean {
        var complete = true
        try { sessions.forgetSavedSession(household) } catch (_: Exception) { complete = false }
        try { operations?.removeAll(household) } catch (_: Exception) { complete = false }
        try { forgetRecovery(household) } catch (_: Exception) { complete = false }
        try { privateNode.forget(household) } catch (_: Exception) { complete = false }
        if (complete && cleanupJournal != null && cleanupEnvironment != null) {
            try {
                confirmationJournal?.let { journal ->
                    journal.pendingLeaveConfirmations(cleanupEnvironment)
                        .filter { it.household == household }
                        .forEach { journal.forgetLeaveConfirmation(cleanupEnvironment, it.preparation) }
                }
                cleanupJournal.completeCleanup(cleanupEnvironment, household)
            } catch (_: Exception) { complete = false }
        }
        return complete
    }

    private suspend fun authenticate(publicKeyJson: String): String = when (val result = passkeys.authenticate(publicKeyJson)) {
        is PasskeyResult.Completed -> result.responseJson
        PasskeyResult.Cancelled -> throw CancellationException()
        PasskeyResult.Unavailable -> throw MemberFailure.Unavailable
        is PasskeyResult.Failed -> throw MemberFailure.Unavailable
    }
}
