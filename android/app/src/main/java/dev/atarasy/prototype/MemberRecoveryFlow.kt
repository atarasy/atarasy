package dev.atarasy.prototype

import java.util.concurrent.CancellationException

data class MemberRecoverySnapshot(
    val keyStatus: MemberRecoveryKeyStatus,
    val configuration: MemberRecoveryConfiguration,
    val requests: List<MemberRecoveryRequest>,
    val log: MemberRecoveryLog,
)

sealed interface MemberRecoveryActionResult {
    data class Completed(val notice: String) : MemberRecoveryActionResult
    data object Cancelled : MemberRecoveryActionResult
    data object NoCredential : MemberRecoveryActionResult
    data class Failed(val failure: Exception) : MemberRecoveryActionResult
}

class MemberRecoveryFlow(
    private val environment: MemberEnvironment,
    private val service: MemberRecoveryService,
    private val privateNode: MemberPrivateNode,
    private val passkeys: PasskeyAuthorizer,
    private val vault: MemberRecoveryMaterialVault,
) {
    suspend fun refresh(): MemberRecoverySnapshot = MemberRecoverySnapshot(
        service.keyStatus(),
        service.configuration(),
        service.requests(),
        service.log(),
    )

    suspend fun registerRecoveryKey(session: MemberSessionInfo): MemberRecoveryActionResult = action {
        val pair = vault.agreementKey(scope(session.household), create = true) ?: throw MemberFailure.Storage
        val prepared = service.prepareKey(pair.publicKey)
        when (val result = passkeys.authenticate(prepared.ceremony.publicKeyJson)) {
            is PasskeyResult.Completed -> {
                service.registerKey(prepared, result.responseJson)
                MemberRecoveryActionResult.Completed("This device can now act only in a named recovery ceremony.")
            }
            PasskeyResult.Cancelled -> MemberRecoveryActionResult.Cancelled
            PasskeyResult.Unavailable -> MemberRecoveryActionResult.NoCredential
            is PasskeyResult.Failed -> MemberRecoveryActionResult.Failed(MemberFailure.Unavailable)
        }
    }

    suspend fun beginLostDeviceRecovery(session: MemberSessionInfo): MemberRecoveryActionResult = action {
        val pair = vault.requesterKey(scope(session.household), create = true) ?: throw MemberFailure.Storage
        service.createRequest(pair.publicKey)
        MemberRecoveryActionResult.Completed("Waiting for the named recoverer and independent notice delivery.")
    }

    suspend fun finish(session: MemberSessionInfo, request: MemberRecoveryRequest): MemberRecoveryActionResult = action {
        if (request.owner != session.household) throw MemberFailure.ScopeMismatch
        val latest = service.request(request.id)
        val release = latest.release
        val host = latest.hostShare
        val expectedDigest = latest.keyDigest
        if (latest.state != "completed" || release == null || host == null || expectedDigest == null) throw MemberFailure.Unavailable
        val requester = vault.requesterKey(scope(session.household), create = false) ?: throw MemberFailure.Unavailable
        val context = MemberRecoveryPacketContext("requester-release", latest.owner, latest.recoverer, latest.id, latest.epoch)
        val recovererShare = MemberRecoveryShare(MemberRecoveryParticipant.RECOVERER, MemberRecoveryPackets.open(release, requester, context))
        val hostShare = MemberRecoveryShare(MemberRecoveryParticipant.HOST, MemberPrivateNodeCodec.data(host))
        val key = MemberRecoveryShares.recover(recovererShare, hostShare)
        if (MemberRecoveryShares.digest(key) != expectedDigest) throw MemberFailure.Storage
        privateNode.installRecoveredKey(key, session)
        vault.removeRequesterKey(scope(session.household))
        MemberRecoveryActionResult.Completed("Recovery completed after the independent notice was delivered.")
    }

    private fun scope(household: String) = MemberPrivateNodeCodec.scope(environment, household)
    fun removeAccountMaterial(household: String) = vault.removeAccountMaterial(scope(household))

    private suspend fun action(block: suspend () -> MemberRecoveryActionResult): MemberRecoveryActionResult = try {
        block()
    } catch (failure: CancellationException) {
        throw failure
    } catch (failure: Exception) {
        MemberRecoveryActionResult.Failed(failure)
    }
}
