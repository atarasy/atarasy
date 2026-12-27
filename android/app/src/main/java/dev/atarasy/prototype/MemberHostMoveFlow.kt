package dev.atarasy.prototype

import dev.atarasy.prototype.MemberHostMoveWire.text
import java.util.concurrent.CancellationException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext

enum class MemberHostMovePhase { IDLE, SIGNING_INTO_TARGET, EXPORTING, IMPORTING, VERIFYING, READY_TO_RETIRE, RETIRING, COMPLETED, SOURCE_RETAINED, UNRESOLVED }
data class MemberHostMoveState(
    val phase: MemberHostMovePhase = MemberHostMovePhase.IDLE,
    val notice: String = "",
    val coverage: String = "",
    val receipt: MemberHostImportReceipt? = null,
)

class MemberHostMoveFlow(
    private val targetEnvironment: MemberEnvironment,
    private val sourceService: MemberHostMoveService,
    private val targetService: MemberHostMoveService,
    private val targetSessions: MemberSessionClient,
    private val sourceNode: MemberPrivateNode,
    private val targetNode: MemberPrivateNode,
    private val sourceOffers: MemberOffers,
    private val targetOffers: MemberOffers,
    private val sourceReviews: MemberReviews,
    private val targetReviews: MemberReviews,
    private val sourcePermissions: MemberPermissions,
    private val targetPermissions: MemberPermissions,
    private val passkeys: PasskeyAuthorizer,
    private val journal: MemberHostMoveJournal? = null,
) {
    var state = MemberHostMoveState(); private set
    private var sourceSession: MemberSessionInfo? = null
    private var targetSession: MemberSessionInfo? = null
    private var targetRecords = emptyList<MemberPrivateNodeRecord>()
    private var exported: MemberHostExport? = null
    private var attestation: MemberHostImportAttestation? = null
    private var sessionGeneration = 0L
    private val sourceEnvironment = sourceService.environment
    private var pending: PendingMemberHostMove? = null
    private val storageAvailable = runCatching {
        pending = journal?.pendingHostMove(sourceEnvironment)?.also {
            if (it.receipt.targetOrigin != targetEnvironment.origin) throw MemberFailure.ScopeMismatch
        }
    }.isSuccess
    val canResume: Boolean get() {
        val record = pending ?: return false
        val activeHousehold = sourceSession?.household
        return activeHousehold == null || activeHousehold == record.receipt.household
    }
    val canStart: Boolean get() = pending == null && storageAvailable && sourceSession != null

    fun setSession(value: MemberSessionInfo?) {
        if (sourceSession == value) return
        resetSession(value)
    }

    private fun resetSession(value: MemberSessionInfo?) {
        sessionGeneration++
        sourceSession = value
        targetSession = null
        targetRecords = emptyList()
        exported = null
        attestation = null
        state = MemberHostMoveState()
    }

    suspend fun prepare(): MemberHostMoveState {
        val source = sourceSession ?: return state
        if (!canStart || state.phase !in setOf(MemberHostMovePhase.IDLE, MemberHostMovePhase.SOURCE_RETAINED, MemberHostMovePhase.UNRESOLVED)) return state
        val started = sessionGeneration
        var imported = false
        var openedTarget: MemberSessionInfo? = null
        try {
            state = state.copy(phase = MemberHostMovePhase.SIGNING_INTO_TARGET, notice = "Sign in to the target host. Source access remains active.", coverage = "", receipt = null)
            val login = targetSessions.loginOptions()
            val loginAssertion = authenticate(login.publicKeyJson)
            if (started != sessionGeneration) return state
            val target = targetSessions.finishLogin(login, loginAssertion)
            openedTarget = target
            if (started != sessionGeneration) return state
            if (target.household != source.household || target.presenters.sorted() != source.presenters.sorted()) throw MemberFailure.ScopeMismatch
            if (journal != null) {
                sourceService.verifyProtocol(targetEnvironment, source.household)
                targetService.verifyProtocol(sourceEnvironment, target.household)
                if (started != sessionGeneration) return state
            }
            state = state.copy(phase = MemberHostMovePhase.EXPORTING)
            val sourceSurface = surface(sourceOffers, sourceReviews, source)
            val originalPermissions = sourcePermissions.list()
            val archive = sourceService.export(targetEnvironment)
            val move = sourceNode.prepareMove(targetEnvironment, source)
            if (started != sessionGeneration) return state
            if (archive.privateRecords != move.source) throw MemberFailure.ScopeMismatch
            state = state.copy(phase = MemberHostMovePhase.IMPORTING)
            val receipt = targetService.import(archive, move.target); imported = true
            if (targetService.importStatus(archive.digest) != receipt) throw MemberFailure.ScopeMismatch
            if (targetNode.open(target) != MemberPrivateNodeState.RECOVERY_REQUIRED) throw MemberFailure.ScopeMismatch
            if (started != sessionGeneration) return state
            targetNode.installRecoveredKey(move.key, target, expectedRecords = move.target)
            state = state.copy(phase = MemberHostMovePhase.VERIFYING)
            val targetSurface = surface(targetOffers, targetReviews, target)
            val movedPermissions = targetPermissions.list()
            if (sourceSurface != targetSurface || originalPermissions.household != movedPermissions.household ||
                originalPermissions.permissions != movedPermissions.permissions || movedPermissions.household != source.household) throw MemberFailure.ScopeMismatch
            val review = targetService.prepareImportAttestation(archive.digest)
            if (review.receipt != receipt) throw MemberFailure.ScopeMismatch
            val response = authenticate(review.ceremony.publicKeyJson)
            currentCoroutineContext().ensureActive()
            if (started != sessionGeneration) return state
            if (journal != null) {
                val record = PendingMemberHostMove(receipt, credential(response))
                journal.saveHostMove(sourceEnvironment, record)
                pending = record
            }
            val proof = targetService.attest(review, response)
            pending?.let { record ->
                val saved = record.copy(attestation = proof.wire)
                journal?.saveHostMove(sourceEnvironment, saved)
                pending = saved
            }
            if (started != sessionGeneration) return state
            openedTarget = null
            targetSession = target; targetRecords = move.target
            exported = archive; attestation = proof
            state = MemberHostMoveState(
                MemberHostMovePhase.READY_TO_RETIRE,
                "Target verification is complete. Source access is still active until you retire it.",
                "${targetSurface.details.size} offers, ${movedPermissions.permissions.size} permissions and ${move.target.size} encrypted private records verified on ${targetEnvironment.relyingPartyId}.",
                receipt,
            )
        } catch (failure: CancellationException) {
            if (started != sessionGeneration) return state
            state = state.copy(phase = if (imported) MemberHostMovePhase.UNRESOLVED else MemberHostMovePhase.SOURCE_RETAINED, notice = "Host move stopped. Source access remains active.")
        } catch (_: Exception) {
            if (started != sessionGeneration) return state
            state = state.copy(
                phase = if (imported) MemberHostMovePhase.UNRESOLVED else MemberHostMovePhase.SOURCE_RETAINED,
                notice = if (imported) "The target may contain an imported copy, but source access remains active. Verify the target before retirement." else "Nothing was retired. Source access remains active.",
            )
        } finally {
            closeTargetSession(openedTarget, started)
        }
        return state
    }

    suspend fun retireSource(): MemberHostMoveState {
        val archive = exported ?: return state; val proof = attestation ?: return state
        val source = sourceSession ?: return state; val target = targetSession ?: return state
        if (state.phase != MemberHostMovePhase.READY_TO_RETIRE) return state
        val started = sessionGeneration
        val expectedTargetRecords = targetRecords
        var submitted = false
        state = state.copy(phase = MemberHostMovePhase.RETIRING)
        try {
            val prepared = sourceService.prepareRetirement(archive.id, proof)
            val assertion = authenticate(prepared.ceremony.publicKeyJson)
            // Recheck both hosts after approval, when the original comparison may be stale.
            sourceNode.verifyMoveRecords(archive.privateRecords, source)
            targetNode.verifyMoveRecords(expectedTargetRecords, target)
            currentCoroutineContext().ensureActive()
            if (started != sessionGeneration) return state
            submitted = true
            sourceService.retire(prepared, assertion)
            if (started != sessionGeneration) return state
            val record = pending
            if (record != null) resolve(record, proof, started) else {
                targetRecords = emptyList()
                state = state.copy(phase = MemberHostMovePhase.COMPLETED, notice = "The target host is verified and source-host access has ended.")
            }
        } catch (_: Exception) {
            if (started != sessionGeneration) return state
            targetRecords = emptyList()
            state = state.copy(
                phase = if (submitted) MemberHostMovePhase.UNRESOLVED else MemberHostMovePhase.SOURCE_RETAINED,
                notice = if (submitted) "Source retirement is unresolved. Do not repeat import. Check target receipt and source access before continuing." else "Host move stopped. Source access remains active.",
                coverage = "",
            )
        } finally {
            closeTargetSession(target, started)
        }
        return state
    }

    suspend fun resume(cancel: Boolean = false): MemberHostMoveState {
        val record = pending ?: return state
        val storage = journal ?: return state
        if (!canResume || (cancel && sourceSession == null) || state.phase !in
            setOf(MemberHostMovePhase.IDLE, MemberHostMovePhase.UNRESOLVED, MemberHostMovePhase.SOURCE_RETAINED)) return state
        val started = sessionGeneration
        var openedTarget: MemberSessionInfo? = null
        state = state.copy(phase = MemberHostMovePhase.RETIRING)
        try {
            val login = targetSessions.loginOptions()
            val response = authenticate(login.publicKeyJson)
            currentCoroutineContext().ensureActive()
            if (started != sessionGeneration) return state
            if (credential(response) != record.credential) throw MemberFailure.ScopeMismatch
            val target = targetSessions.finishLogin(login, response)
            openedTarget = target
            if (started != sessionGeneration) return state
            if (target.household != record.receipt.household) throw MemberFailure.ScopeMismatch
            val proof = record.attestation?.let { MemberHostImportAttestation(record.receipt, it) } ?: run {
                val recovered = try {
                    targetService.recoverAttestation(record.receipt, record.credential)
                } catch (failure: MemberFailure.Http) {
                    if (failure.status != 404) throw failure
                    val review = targetService.prepareImportAttestation(record.receipt.archiveDigest)
                    if (review.receipt != record.receipt) throw MemberFailure.ScopeMismatch
                    val retry = authenticate(review.ceremony.publicKeyJson)
                    currentCoroutineContext().ensureActive()
                    if (started != sessionGeneration) return state
                    if (credential(retry) != record.credential) throw MemberFailure.ScopeMismatch
                    targetService.attest(review, retry)
                }
                val saved = record.copy(attestation = recovered.wire)
                storage.saveHostMove(sourceEnvironment, saved)
                pending = saved
                recovered
            }
            if (cancel) {
                currentCoroutineContext().ensureActive()
                if (started != sessionGeneration) return state
                try { sourceService.cancelMove(record.receipt) }
                catch (failure: MemberFailure.Http) {
                    // Only a signed terminal outcome can confirm a previous retirement or cancellation.
                    if (failure.status != 404) throw failure
                }
            }
            resolve(record, proof, started)
        } catch (failure: CancellationException) {
            if (started == sessionGeneration) state = state.copy(phase = MemberHostMovePhase.UNRESOLVED)
            throw failure
        } catch (_: Exception) {
            if (started == sessionGeneration) {
                state = state.copy(phase = MemberHostMovePhase.UNRESOLVED, notice = "The move is still pending. Try again when both hosts are available.")
            }
        } finally {
            closeTargetSession(openedTarget, started)
        }
        return state
    }

    private suspend fun closeTargetSession(session: MemberSessionInfo?, started: Long) {
        if (session == null) return
        withContext(NonCancellable) {
            if (started == sessionGeneration) {
                targetSession = null
                targetNode.lock()
            }
            runCatching { targetSessions.endHostMoveSession(session) }
        }
    }

    private suspend fun resolve(record: PendingMemberHostMove, proof: MemberHostImportAttestation, started: Long) {
        val storage = journal ?: throw MemberFailure.Storage
        currentCoroutineContext().ensureActive()
        if (started != sessionGeneration) return
        val terminal = sourceService.terminalProof(proof)
        currentCoroutineContext().ensureActive()
        if (started != sessionGeneration) return
        targetService.releaseImport(terminal)
        if (terminal.outcome == MemberHostTerminalOutcome.RETIRED) sourceService.forgetRetiredSession(record.receipt.household)
        storage.forgetHostMove(sourceEnvironment, record.receipt.move)
        pending = null
        if (started != sessionGeneration) return
        targetRecords = emptyList()
        state = if (terminal.outcome == MemberHostTerminalOutcome.RETIRED) {
            state.copy(phase = MemberHostMovePhase.COMPLETED, notice = "The target host is verified and source-host access has ended.")
        } else {
            state.copy(phase = MemberHostMovePhase.SOURCE_RETAINED, notice = "The move was cancelled. Source access is unchanged.")
        }
    }

    private fun credential(response: String): String = MemberHostMoveWire.malformed {
        val assertion = MemberHostMoveWire.objectOf(response)
        val id = assertion.text("id")
        require(id.isNotEmpty() && id == assertion.text("rawId")) { "scope" }
        id
    }

    suspend fun lock() = pause(keeping = null)

    suspend fun pause() = pause(keeping = sourceSession)

    private suspend fun pause(keeping: MemberSessionInfo?) {
        val session = targetSession
        resetSession(keeping)
        if (session == null) {
            targetSessions.lockLocalAccess()
            targetNode.lock()
        } else {
            closeTargetSession(session, sessionGeneration)
        }
    }

    private suspend fun authenticate(publicKeyJson: String): String = when (val result = passkeys.authenticate(publicKeyJson)) {
        is PasskeyResult.Completed -> result.responseJson
        PasskeyResult.Cancelled -> throw CancellationException()
        PasskeyResult.Unavailable -> throw MemberFailure.Unavailable
        is PasskeyResult.Failed -> throw MemberFailure.Unavailable
    }

    private data class Surface(val summaries: List<List<MemberOfferSummary>>, val details: Map<String, MemberOfferDetail>, val settlements: Map<String, ProtocolSettlement>)
    private suspend fun surface(offers: MemberOffers, reviews: MemberReviews, session: MemberSessionInfo): Surface {
        val summaries = mutableListOf<List<MemberOfferSummary>>(); val details = sortedMapOf<String, MemberOfferDetail>(); val settlements = sortedMapOf<String, ProtocolSettlement>()
        session.presenters.sorted().forEach { presenter ->
            val rows = offers.list(presenter).sortedBy { it.id }; summaries += rows
            rows.forEach { row ->
                val detail = offers.detail(row); details[row.id] = detail
                if (row.state == "settled") {
                    val review = reviews.load(detail) as? MemberReview.Settlement ?: throw MemberFailure.ScopeMismatch
                    settlements[row.id] = review.value
                }
            }
        }
        return Surface(summaries, details, settlements)
    }
}
