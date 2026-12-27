package dev.atarasy.prototype

import java.nio.file.Files
import javax.crypto.spec.SecretKeySpec

import java.util.Base64
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

private class InertPrivateNodeVault : MemberPrivateNodeKeyVault {
    override fun load(scope: String): ByteArray? = throw AssertionError("not used by lock()")
    override fun create(scope: String): ByteArray = throw AssertionError("not used by lock()")
    override fun forget(scope: String) {}
    override fun install(scope: String, key: ByteArray) = throw AssertionError("not used by lock()")
}

private class ScriptedPasskeyAuthorizer(private val result: PasskeyResult) : PasskeyAuthorizer {
    var calls = 0; private set
    override suspend fun authenticate(serverRequestJson: String): PasskeyResult { calls++; return result }
}

class MemberLeaveFlowTest {
    private val environment = MemberEnvironment.create("test", "https://unit.example")
    private val household = "key:" + "A".repeat(43)
    private val info = MemberSessionInfo("session", household, emptyList(), 1_800_000_100_000)
    private val token = "amr1_" + "A".repeat(43)
    private val credential = "YQ"
    private val digest = MemberPrivateNodeCodec.b64(ByteArray(32) { 3 })

    private fun sessionJson() = buildJsonObject {
        put("id", JsonPrimitive(info.id)); put("household", JsonPrimitive(info.household)); put("presenters", buildJsonArray {}); put("expiresAt", JsonPrimitive(info.expiresAt))
    }
    private fun response(path: String, value: JsonObject, status: Int = 200) =
        MemberHttpResponse(environment.origin + path, environment.origin + path, status, "application/json", "no-store", value.toString().toByteArray())
    private fun statusReply(blocked: Boolean) = buildJsonObject {
        put("profile", JsonPrimitive("atarasy.member-leave-status.1")); put("household", JsonPrimitive(household))
        put("blockers", buildJsonArray { if (blocked) add(buildJsonObject { put("kind", JsonPrimitive("offer_in_progress")); put("id", JsonPrimitive("11111111-1111-4111-8111-111111111111")) }) })
    }
    private fun prepareReply() = buildJsonObject {
        put("profile", JsonPrimitive("atarasy.member-leave.1")); put("id", JsonPrimitive("33333333-3333-4333-8333-333333333333")); put("household", JsonPrimitive(household))
        put("origin", JsonPrimitive(environment.origin)); put("rpID", JsonPrimitive(environment.relyingPartyId)); put("expiresAt", JsonPrimitive(1_800_000_001_000)); put("digest", JsonPrimitive(digest))
        put("publicKey", buildJsonObject {
            put("challenge", JsonPrimitive(digest)); put("rpId", JsonPrimitive(environment.relyingPartyId)); put("timeout", JsonPrimitive(1_000)); put("userVerification", JsonPrimitive("required"))
            put("allowCredentials", buildJsonArray { add(buildJsonObject { put("type", JsonPrimitive("public-key")); put("id", JsonPrimitive(credential)) }) })
        })
    }
    private fun blockedReply() = buildJsonObject {
        put("error", JsonPrimitive("leave_blocked"))
        put("blockers", buildJsonArray { add(buildJsonObject { put("kind", JsonPrimitive("statement_unsigned")); put("id", JsonPrimitive("22222222-2222-4222-8222-222222222222")) }) })
    }
    private fun leftReply() = buildJsonObject {
        put("profile", JsonPrimitive("atarasy.member-left.1")); put("household", JsonPrimitive(household)); put("leftAt", JsonPrimitive(1_800_000_000_500))
        put("deleted", buildJsonObject { put("offers", JsonPrimitive(0)) })
    }
    private fun assertionJson(challenge: String = digest) = buildJsonObject {
        val clientData = buildJsonObject { put("type", JsonPrimitive("webauthn.get")); put("challenge", JsonPrimitive(challenge)); put("origin", JsonPrimitive(environment.origin)) }
        put("id", JsonPrimitive(credential)); put("rawId", JsonPrimitive(credential)); put("type", JsonPrimitive("public-key"))
        put("response", buildJsonObject {
            put("clientDataJSON", JsonPrimitive(Base64.getUrlEncoder().withoutPadding().encodeToString(clientData.toString().toByteArray())))
            put("authenticatorData", JsonPrimitive("YQ")); put("signature", JsonPrimitive("YQ")); put("userHandle", kotlinx.serialization.json.JsonNull)
        })
    }.toString()

    /** §14.3: the device's journal, so a test can see it cleared. */
    private class RecordingOperations : MemberOperationStore {
        val cleared = mutableListOf<String>()
        override fun save(handle: MemberOperationHandle) {}
        override fun load(id: String): MemberOperationHandle? = null
        override fun handles(): List<MemberOperationHandle> = emptyList()
        override fun claim(handle: MemberOperationHandle, signature: String) {}
        override fun removeAll(household: String) { cleared.add(household) }
    }

    private fun flow(replies: List<MemberHttpResponse>, passkeys: PasskeyAuthorizer, operations: MemberOperationStore? = null, forgetRecovery: (String) -> Unit = {}): Pair<MemberLeaveFlow, MemberSessionClient> {
        val transport = DecisionTransport(ArrayDeque(listOf(response("/auth/session", sessionJson())) + replies))
        val sessions = MemberSessionClient(environment, transport, DecisionVault(StoredMemberSession(token, info))) { 1_800_000_000_000 }
        runBlocking { sessions.restore(household) }
        val service = MemberLeaveService(environment, sessions, now = { 1_800_000_000_000 })
        val privateNode = MemberPrivateNode(environment, MemberPrivateNodeRemote(sessions), InertPrivateNodeVault())
        val flow = MemberLeaveFlow(service, sessions, privateNode, passkeys, operations, forgetRecovery)
        flow.setSession(info)
        return flow to sessions
    }

    @Test fun `deleteAccount clears the local session on success`() = runBlocking {
        val (flow, sessions) = flow(listOf(response("/member/account/leave", statusReply(blocked = false)), response("/member/account/leave/prepare", prepareReply()), response("/member/account/leave/submit", leftReply())), ScriptedPasskeyAuthorizer(PasskeyResult.Completed(assertionJson())))
        assertEquals(MemberLeavePhase.READY, flow.refreshStatus().phase)
        val result = flow.deleteAccount()
        assertEquals(MemberLeavePhase.DONE, result.phase)
        assertEquals(household, result.result?.household)
        assertThrows(MemberFailure.Expired::class.java) { runBlocking { sessions.activeInfo() } }
        // A second call is inert: the flow's own session was cleared, and it is no longer READY.
        assertEquals(MemberLeavePhase.DONE, flow.deleteAccount().phase)
    }

    @Test fun `deleteAccount clears the device's own journal of that household`() = runBlocking {
        val operations = RecordingOperations()
        val (flow, _) = flow(listOf(response("/member/account/leave", statusReply(blocked = false)), response("/member/account/leave/prepare", prepareReply()), response("/member/account/leave/submit", leftReply())), ScriptedPasskeyAuthorizer(PasskeyResult.Completed(assertionJson())), operations)
        assertEquals(MemberLeavePhase.READY, flow.refreshStatus().phase)
        assertEquals(MemberLeavePhase.DONE, flow.deleteAccount().phase)
        assertEquals(listOf(household), operations.cleared)
    }

    @Test fun `confirmed deletion still attempts recovery cleanup and reports a journal failure`() = runBlocking {
        val operations = object : MemberOperationStore by RecordingOperations() {
            override fun removeAll(household: String) { throw MemberFailure.Storage }
        }
        val recoveredScopes = mutableListOf<String>()
        val (flow, sessions) = flow(
            listOf(response("/member/account/leave", statusReply(blocked = false)), response("/member/account/leave/prepare", prepareReply()), response("/member/account/leave/submit", leftReply())),
            ScriptedPasskeyAuthorizer(PasskeyResult.Completed(assertionJson())),
            operations,
        ) { recoveredScopes += it }
        flow.refreshStatus()
        val result = flow.deleteAccount()
        assertEquals(MemberLeavePhase.DONE, result.phase)
        assertEquals(listOf(household), recoveredScopes)
        assertTrue(result.notice.contains("could not be removed"))
        assertThrows(MemberFailure.Expired::class.java) { runBlocking { sessions.activeInfo() } }
        Unit
    }

    @Test fun `confirmed deletion restores a missed journal write and resumes offline after restart`() = runBlocking {
        val directory = Files.createTempDirectory("atarasy-verified-cleanup-").toFile()
        try {
            val cipher = AesGcmEnvelopeCipher { SecretKeySpec(ByteArray(32) { 4 }, "AES") }
            val vault = EncryptedFileSessionVault(directory, cipher)
            var journalAvailable = true
            val intermittent = object : MemberSessionVault by vault, MemberCleanupJournal by vault {
                override fun pendingCleanup(environment: MemberEnvironment): String? {
                    if (!journalAvailable) throw MemberFailure.Storage
                    return vault.pendingCleanup(environment)
                }

                override fun recordCleanup(environment: MemberEnvironment, household: String) {
                    if (!journalAvailable) throw MemberFailure.Storage
                    vault.recordCleanup(environment, household)
                }
            }
            vault.save(environment, StoredMemberSession(token, info))
            val transport = DecisionTransport(ArrayDeque(listOf(
                response("/auth/session", sessionJson()),
                response("/member/account/leave", statusReply(blocked = false)),
                response("/member/account/leave/prepare", prepareReply()),
                response("/member/account/leave/submit", leftReply()),
            )))
            val sessions = MemberSessionClient(environment, transport, intermittent) { 1_800_000_000_000 }
            sessions.restore(household)
            val service = MemberLeaveService(environment, sessions, now = { 1_800_000_000_000 })
            val node = MemberPrivateNode(environment, MemberPrivateNodeRemote(sessions), InertPrivateNodeVault())
            val passkeys = ScriptedPasskeyAuthorizer(PasskeyResult.Completed(assertionJson()))
            var eraseAttempts = 0
            val original = MemberLeaveFlow(
                service, sessions, node, passkeys,
                forgetRecovery = {
                    eraseAttempts++
                    throw MemberFailure.Storage
                },
                cleanupJournal = intermittent, cleanupEnvironment = environment,
            )
            original.setSession(info)
            assertEquals(MemberLeavePhase.READY, original.refreshStatus().phase)
            journalAvailable = false
            assertEquals(MemberLeavePhase.DONE, original.deleteAccount().phase)
            assertNull(vault.pendingCleanup(environment))
            assertFalse(original.retryPendingCleanup())
            assertEquals(2, eraseAttempts)
            journalAvailable = true
            assertNull(vault.load(environment, household))
            assertEquals(MemberAuthenticationResult.Failed(MemberFailure.CleanupPending), original.authenticateIfClean {
                throw AssertionError("Authentication must wait for local cleanup")
            })
            assertEquals(3, eraseAttempts)
            assertEquals(household, vault.pendingCleanup(environment))
            assertThrows(MemberFailure.CleanupPending::class.java) { runBlocking { sessions.loginOptions() } }

            val reopened = EncryptedFileSessionVault(directory, cipher)
            val offline = DecisionTransport(ArrayDeque())
            val replacementSessions = MemberSessionClient(environment, offline, reopened)
            val replacement = MemberLeaveFlow(
                MemberLeaveService(environment, replacementSessions),
                replacementSessions, node, passkeys,
                cleanupJournal = reopened, cleanupEnvironment = environment,
            )
            var authCalled = false
            replacement.authenticateIfClean {
                authCalled = true
                assertNull(reopened.pendingCleanup(environment))
                MemberAuthenticationResult.NoCredential
            }
            assertTrue(authCalled)
            assertTrue(offline.requests.isEmpty())
        } finally {
            directory.deleteRecursively()
        }
        Unit
    }

    @Test fun `a dropped confirmation preserves the scope until validated readback after reopening the vault`() = runBlocking {
        val directory = Files.createTempDirectory("atarasy-leave-readback-").toFile()
        try {
            val now = { 1_800_000_000_000L }
            val cipher = AesGcmEnvelopeCipher { SecretKeySpec(ByteArray(32) { 5 }, "AES") }
            val vault = EncryptedFileSessionVault(directory, cipher)
            vault.save(environment, StoredMemberSession(token, info))
            val intermittent = object : MemberCleanupJournal by vault, MemberLeaveConfirmationJournal by vault {
                var available = false
                override fun saveLeaveConfirmation(environment: MemberEnvironment, record: MemberLeaveConfirmation) {
                    if (!available) throw MemberFailure.Storage
                    vault.saveLeaveConfirmation(environment, record)
                }
            }
            val preparation = "33333333-3333-4333-8333-333333333333"
            val otherPreparation = "44444444-4444-4444-8444-444444444444"
            val otherHousehold = "unrelated-household"
            val other = MemberLeaveConfirmation(otherHousehold, "Yg", otherPreparation, MemberLeaveWire.newCapability())
            val expires = 1_800_000_001_000L
            var preparedDigest = ""
            var reviewedCommitment = ""
            var submitted = 0
            var confirmationStatus = 404
            var otherRefused = false
            var lookups = 0
            val transport = object : MemberHttpTransport {
                override suspend fun send(request: MemberHttpRequest): MemberHttpResponse {
                    return when (request.path) {
                        "/auth/session" -> response(request.path, sessionJson())
                        "/member/account/leave" -> response(request.path, statusReply(blocked = false))
                        "/member/account/leave/prepare" -> {
                            reviewedCommitment = Json.parseToJsonElement(requireNotNull(request.body).decodeToString())
                                .jsonObject.getValue("confirmationDigest").jsonPrimitive.content
                            val scope = listOf("atarasy.member-leave.2", preparation, household, environment.origin, environment.relyingPartyId)
                            val fields = scope.map(::JsonPrimitive) + listOf(JsonPrimitive(expires), JsonPrimitive(reviewedCommitment))
                            preparedDigest = Canonical.challenge(JsonArray(fields).toString())
                            val legacy = prepareReply()
                            val prepared = JsonObject(legacy + mapOf(
                                "profile" to JsonPrimitive(scope.first()), "digest" to JsonPrimitive(preparedDigest),
                                "confirmationDigest" to JsonPrimitive(reviewedCommitment),
                                "publicKey" to JsonObject(legacy.getValue("publicKey").jsonObject + ("challenge" to JsonPrimitive(preparedDigest))),
                            ))
                            response(request.path, prepared)
                        }
                        "/member/account/leave/submit" -> {
                            submitted++
                            val saved = vault.pendingLeaveConfirmations(environment).single { it.household == household }
                            assertEquals(preparation, saved.preparation)
                            assertTrue(Canonical.challenge(saved.capability) == reviewedCommitment)
                            throw MemberFailure.Unavailable
                        }
                        "/member/account/leave/confirmation" -> {
                            lookups++
                            assertNull(request.token)
                            val lookup = Json.parseToJsonElement(requireNotNull(request.body).decodeToString()).jsonObject
                            val lookupPreparation = lookup.getValue("preparation").jsonPrimitive.content
                            if (lookupPreparation == otherPreparation) {
                                assertEquals(other.capability, lookup.getValue("capability").jsonPrimitive.content)
                                return if (otherRefused) {
                                    response(request.path, buildJsonObject {
                                        put("profile", JsonPrimitive("atarasy.member-leave-refused.1"))
                                    })
                                } else response(request.path, buildJsonObject {}, 404)
                            }
                            assertEquals(preparation, lookupPreparation)
                            assertTrue(Canonical.challenge(lookup.getValue("capability").jsonPrimitive.content) == reviewedCommitment)
                            val committed = response(request.path, buildJsonObject { put("profile", JsonPrimitive("atarasy.member-leave-committed.1")) })
                            when (confirmationStatus) {
                                404 -> response(request.path, buildJsonObject { put("error", JsonPrimitive("leave_confirmation_unavailable")) }, 404)
                                422 -> committed.copy(body = """{"profile":"other","profile":"atarasy.member-leave-refused.1"}""".toByteArray())
                                else -> committed
                            }
                        }
                        else -> error("Unexpected request path")
                    }
                }
            }
            val passkeys = object : PasskeyAuthorizer {
                override suspend fun authenticate(serverRequestJson: String) = PasskeyResult.Completed(assertionJson(preparedDigest))
            }
            fun account(store: MemberCleanupJournal, sessions: MemberSessionClient, operations: MemberOperationStore) =
                MemberLeaveFlow(
                    MemberLeaveService(environment, sessions, now),
                    sessions, MemberPrivateNode(environment, MemberPrivateNodeRemote(sessions), InertPrivateNodeVault()),
                    passkeys, operations, cleanupJournal = store, cleanupEnvironment = environment, confirmAfterRestart = true,
                )

            val originalSessions = MemberSessionClient(environment, transport, vault, now)
            originalSessions.restore(household)
            val original = account(intermittent, originalSessions, RecordingOperations())
            original.setSession(info)
            assertEquals(MemberLeavePhase.READY, original.refreshStatus().phase)
            assertEquals(MemberLeavePhase.FAILED, original.deleteAccount().phase)
            assertEquals(0, submitted)
            assertTrue(vault.pendingLeaveConfirmations(environment).isEmpty())
            val otherSession = StoredMemberSession(token, info.copy(household = otherHousehold))
            vault.save(environment, otherSession)
            vault.saveLeaveConfirmation(environment, other)
            intermittent.available = true
            assertEquals(MemberLeavePhase.READY, original.refreshStatus().phase)
            assertEquals(MemberLeavePhase.FAILED, original.deleteAccount().phase)
            assertEquals(1, submitted)
            assertTrue(vault.load(environment, household) != null)

            val reopened = EncryptedFileSessionVault(directory, cipher)
            val operations = RecordingOperations()
            val restarted = account(reopened, MemberSessionClient(environment, transport, reopened, now), operations)
            assertTrue(restarted.retryPendingCleanup())
            assertTrue(operations.cleared.isEmpty())
            assertTrue(reopened.load(environment, household) != null)
            assertEquals(setOf(preparation, otherPreparation), reopened.pendingLeaveConfirmations(environment).map { it.preparation }.toSet())
            confirmationStatus = 422
            assertTrue(restarted.retryPendingCleanup())
            assertTrue(operations.cleared.isEmpty())
            assertEquals(setOf(preparation, otherPreparation), reopened.pendingLeaveConfirmations(environment).map { it.preparation }.toSet())
            otherRefused = true
            assertTrue(restarted.retryPendingCleanup())
            assertTrue(operations.cleared.isEmpty())
            assertEquals(otherSession, reopened.load(environment, otherHousehold))
            assertEquals(preparation, reopened.pendingLeaveConfirmations(environment).single().preparation)
            confirmationStatus = 200
            assertTrue(restarted.retryPendingCleanup())
            assertEquals(listOf(household), operations.cleared)
            assertNull(reopened.load(environment, household))
            assertEquals(otherSession, reopened.load(environment, otherHousehold))
            assertTrue(reopened.pendingLeaveConfirmations(environment).isEmpty())
            assertEquals(9, lookups)
            assertEquals(1, submitted)
        } finally {
            directory.deleteRecursively()
        }
        Unit
    }

    @Test fun `deleteAccount keeps the local session when submit reports a blocker`() = runBlocking {
        val (flow, sessions) = flow(listOf(response("/member/account/leave", statusReply(blocked = false)), response("/member/account/leave/prepare", prepareReply()), response("/member/account/leave/submit", blockedReply(), 409)), ScriptedPasskeyAuthorizer(PasskeyResult.Completed(assertionJson())))
        assertEquals(MemberLeavePhase.READY, flow.refreshStatus().phase)
        val result = flow.deleteAccount()
        assertEquals(MemberLeavePhase.BLOCKED, result.phase)
        assertEquals(listOf("statement_unsigned"), result.blockers.map { it.kind })
        assertEquals(info, sessions.activeInfo())
    }

    @Test fun `refreshStatus reports blockers without touching the session`() = runBlocking {
        val (flow, sessions) = flow(listOf(response("/member/account/leave", statusReply(blocked = true))), ScriptedPasskeyAuthorizer(PasskeyResult.Unavailable))
        val result = flow.refreshStatus()
        assertEquals(MemberLeavePhase.BLOCKED, result.phase)
        assertEquals(listOf("offer_in_progress"), result.blockers.map { it.kind })
        assertEquals(info, sessions.activeInfo())
    }

    @Test fun `deleteAccount is a no-op outside the ready phase`() = runBlocking {
        val (flow, sessions) = flow(emptyList(), ScriptedPasskeyAuthorizer(PasskeyResult.Unavailable))
        // Never moved to READY: refreshStatus was never called.
        val result = flow.deleteAccount()
        assertEquals(MemberLeavePhase.IDLE, result.phase)
        assertEquals(info, sessions.activeInfo())
    }

    @Test fun `setSession null resets the flow's state`() = runBlocking {
        val (flow, _) = flow(listOf(response("/member/account/leave", statusReply(blocked = false))), ScriptedPasskeyAuthorizer(PasskeyResult.Unavailable))
        assertEquals(MemberLeavePhase.READY, flow.refreshStatus().phase)
        flow.setSession(null)
        assertEquals(MemberLeavePhase.IDLE, flow.state.phase)
        // Gated on session again: refreshStatus is now inert.
        assertEquals(MemberLeavePhase.IDLE, flow.refreshStatus().phase)
    }
}
