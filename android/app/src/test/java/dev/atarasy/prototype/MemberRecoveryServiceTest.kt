package dev.atarasy.prototype

import java.nio.file.Files
import java.security.MessageDigest
import java.util.Base64
import javax.crypto.spec.SecretKeySpec
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class MemberRecoveryServiceTest {
    private val json = Json { ignoreUnknownKeys = false }
    private val root by lazy { json.parseToJsonElement(checkNotNull(javaClass.getResource("/member-recovery-runtime.json")).readText()).jsonObject }
    private val environment = MemberEnvironment.create("test", "https://unit.example")
    private val owner by lazy { MemberSessionCodec.decodeSession(root.getValue("ownerSession").toString().toByteArray()) }
    private fun response(path: String, value: kotlinx.serialization.json.JsonElement, status: Int = 200) = MemberHttpResponse(environment.origin + path, environment.origin + path, status, "application/json", "no-store", value.toString().toByteArray())
    private fun service(session: MemberSessionInfo, replies: List<MemberHttpResponse>): Pair<MemberRecoveryService, DecisionTransport> {
        val transport = DecisionTransport(ArrayDeque(listOf(response("/auth/session", if (session == owner) root.getValue("ownerSession") else root.getValue("recovererSession"))) + replies))
        val sessions = MemberSessionClient(environment, transport, DecisionVault(StoredMemberSession("amr1_" + "A".repeat(43), session))) { 1_800_000_000_001 }
        runBlocking { sessions.restore(session.household) }
        return MemberRecoveryService(environment, sessions, now = { 1_800_000_000_001 }) to transport
    }
    private fun assertion(ceremony: MemberRecoveryCeremony): String {
        val client = """{"type":"webauthn.get","challenge":"${ceremony.publicKey.getValue("challenge").jsonPrimitive.content}","origin":"${environment.origin}"}"""
        return """{"id":"${ceremony.credentialId}","response":{"clientDataJSON":"${Base64.getUrlEncoder().withoutPadding().encodeToString(client.toByteArray())}","authenticatorData":"YQ","signature":"YQ"}}"""
    }

    @Test fun `captured configuration request projections and notice logs validate`() {
        val participant = MemberRecoveryWire.participant(root.getValue("participant").toString().toByteArray(), root.getValue("recovererSession").jsonObject.getValue("household").jsonPrimitive.content)
        assertEquals(root.getValue("recoveryPublicKey").jsonPrimitive.content, participant.publicKey)
        val configured = MemberRecoveryWire.configuration(root.getValue("configured").toString().toByteArray(), owner.household); assertEquals(1L, configured.epoch)
        val created = MemberRecoveryWire.request(root.getValue("created"), owner.household); assertEquals("pending", created.state); assertNull(created.recovererPacket)
        val recoverer = MemberSessionCodec.decodeSession(root.getValue("recovererSession").toString().toByteArray())
        val listed = MemberRecoveryWire.requests(root.getValue("recovererList").toString().toByteArray(), recoverer.household); assertNotNull(listed.single().recovererPacket)
        assertEquals("notice_pending", MemberRecoveryWire.log(root.getValue("pendingLog").toString().toByteArray(), owner.household).events.single().state)
        assertEquals("completed", MemberRecoveryWire.log(root.getValue("finalLog").toString().toByteArray(), owner.household).events.single().state)
    }

    @Test fun `owner prepares and submits the exact recovery configuration`() = runBlocking {
        val draftRow = root.getValue("configuration").jsonObject
        val draft = MemberRecoveryConfigurationDraft(
            draftRow.getValue("epoch").jsonPrimitive.content.toLong(), draftRow.getValue("recoverer").jsonPrimitive.content,
            draftRow.getValue("keyDigest").jsonPrimitive.content, draftRow.getValue("hostShare").jsonPrimitive.content,
            draftRow.getValue("recovererPacket").jsonPrimitive.content, draftRow.getValue("noticeChannel").jsonPrimitive.content,
        )
        val recovererDigest = root.getValue("participant").jsonObject.getValue("keyDigest").jsonPrimitive.content
        val (service, transport) = service(owner, listOf(response("/member/recovery/configuration/prepare", root.getValue("preparedConfiguration")), response("/member/recovery/configuration/submit", root.getValue("configured"))))
        val stale = owner.copy(id = "superseded")
        val requesterKey = root.getValue("created").jsonObject.getValue("requesterPublicKey").jsonPrimitive.content
        val approval = root.getValue("preparedApproval").jsonObject
        val release = approval.getValue("release").jsonPrimitive.content
        val requestId = approval.getValue("request").jsonObject.getValue("id").jsonPrimitive.content
        assertEquals(MemberFailure.Superseded, runCatching { service.prepareKey(requesterKey, stale) }.exceptionOrNull())
        assertEquals(MemberFailure.Superseded, runCatching { service.createRequest(requesterKey, stale) }.exceptionOrNull())
        assertEquals(MemberFailure.Superseded, runCatching { service.prepareApproval(requestId, release, stale) }.exceptionOrNull())
        assertEquals(MemberFailure.Superseded, runCatching { service.prepareConfiguration(draft, recovererDigest, stale) }.exceptionOrNull())
        assertEquals(listOf("/auth/session"), transport.requests.map { it.path })
        val prepared = service.prepareConfiguration(draft, recovererDigest, owner)
        assertEquals(draft, prepared.draft); assertEquals("unit.example", prepared.ceremony.publicKey.getValue("rpId").jsonPrimitive.content)
        val configured = service.submitConfiguration(prepared, assertion(prepared.ceremony)); assertEquals(draft.keyDigest, configured.keyDigest)
        assertEquals(listOf("/auth/session", "/member/recovery/configuration/prepare", "/member/recovery/configuration/submit"), transport.requests.map { it.path })
    }

    @Test fun `cancellation verifies the exact review before signing and preserves the request scope`() = runBlocking {
        val approved = root.getValue("created").jsonObject + ("state" to JsonPrimitive("approved"))
        val request = MemberRecoveryWire.request(JsonObject(approved), owner.household)
        val path = "/member/recovery/requests/${request.id}/cancel"
        val signed = """["atarasy.member-recovery-cancel.1","${owner.household}","${request.id}","${request.owner}","${request.recoverer}","${request.epoch}","approved"]"""
        val challenge = MemberPrivateNodeCodec.b64(MessageDigest.getInstance("SHA-256").digest(signed.toByteArray()))
        val originalOptions = root.getValue("preparedConfiguration").jsonObject.getValue("publicKey").jsonObject
        val changedOptions = JsonObject(originalOptions + ("challenge" to JsonPrimitive(challenge.reversed())))
        val correctOptions = JsonObject(originalOptions + ("challenge" to JsonPrimitive(challenge)))
        val reviewFields = mapOf(
            "id" to JsonPrimitive("11111111-1111-4111-8111-111111111111"),
            "request" to JsonObject(approved),
            "expiresAt" to JsonPrimitive(1_800_000_060_000),
        )
        val replacedRequest = JsonObject(approved + ("id" to JsonPrimitive("22222222-2222-4222-8222-222222222222")))
        val wireCancellation = JsonObject(approved + ("state" to JsonPrimitive("cancelled")))
        val (service, transport) = service(owner, listOf(
            response("$path/prepare", JsonObject(reviewFields + ("publicKey" to changedOptions))),
            response("$path/prepare", JsonObject(reviewFields + mapOf("request" to replacedRequest, "publicKey" to correctOptions))),
            response("$path/prepare", JsonObject(reviewFields + ("publicKey" to correctOptions))),
            response(path, wireCancellation),
        ))
        assertEquals(MemberFailure.Superseded, runCatching { service.prepareCancellation(request, owner.copy(id = "changed")) }.exceptionOrNull())
        assertEquals(MemberFailure.ScopeMismatch, runCatching { service.prepareCancellation(request, owner) }.exceptionOrNull())
        assertEquals(MemberFailure.ScopeMismatch, runCatching { service.prepareCancellation(request, owner) }.exceptionOrNull())
        val prepared = service.prepareCancellation(request, owner)
        assertEquals(MemberFailure.ScopeMismatch, runCatching { service.cancel(prepared, assertion(prepared.ceremony.copy(credentialId = "YQ"))) }.exceptionOrNull())
        assertEquals(request.copy(state = "cancelled"), service.cancel(prepared, assertion(prepared.ceremony)))
        assertEquals(listOf("/auth/session", "$path/prepare", "$path/prepare", "$path/prepare", path), transport.requests.map { it.path })
    }

    @Test fun `ambiguous cancellation options stop before reaching the passkey gateway`() = runBlocking {
        val approved = JsonObject(root.getValue("created").jsonObject + ("state" to JsonPrimitive("approved")))
        val request = MemberRecoveryWire.request(approved, owner.household)
        val path = "/member/recovery/requests/${request.id}/cancel/prepare"
        val options = root.getValue("preparedConfiguration").jsonObject.getValue("publicKey").jsonObject
        val review = JsonObject(mapOf(
            "id" to JsonPrimitive("11111111-1111-4111-8111-111111111111"),
            "request" to approved,
            "expiresAt" to JsonPrimitive(1_800_000_060_000),
            "publicKey" to options,
        ))
        val withDuplicateOptions = review.toString().removeSuffix("}") + ""","publicKey":$options}"""
        val duplicateKey = "chall" + '\\' + "u0065nge"
        val withDuplicateChallenge = review.toString().replace(
            """"publicKey":{""", """"publicKey":{"$duplicateKey":"other",""",
        )
        val (service, transport) = service(owner, listOf(
            response(path, review).copy(body = withDuplicateOptions.toByteArray()),
            response(path, review).copy(body = withDuplicateChallenge.toByteArray()),
        ))
        var gatewayCalls = 0
        val passkeys = object : PasskeyAuthorizer {
            override suspend fun authenticate(serverRequestJson: String): PasskeyResult {
                gatewayCalls++
                return PasskeyResult.Cancelled
            }
        }
        val directory = Files.createTempDirectory("atarasy-cancel-options-").toFile()
        try {
            val wrapping = AesGcmEnvelopeCipher { SecretKeySpec(ByteArray(32), "AES") }
            val unusedSessions = MemberSessionClient(environment, DecisionTransport(ArrayDeque()), DecisionVault(null))
            val node = MemberPrivateNode(environment, MemberPrivateNodeRemote(unusedSessions), EncryptedFilePrivateNodeKeyVault(directory, wrapping))
            val flow = MemberRecoveryFlow(environment, service, node, passkeys, EncryptedFileRecoveryMaterialVault(directory, wrapping), null)
            repeat(2) {
                val result = flow.cancel(owner, request) as MemberRecoveryActionResult.Failed
                assertEquals(MemberFailure.Malformed, result.failure)
            }
            assertEquals(0, gatewayCalls)
            assertEquals(listOf("/auth/session", path, path), transport.requests.map { it.path })
        } finally {
            directory.deleteRecursively()
        }
    }

    @Test fun `material vault encrypts keys and shares and removes requester key`() {
        val directory = Files.createTempDirectory("atarasy-recovery-material-").toFile(); val wrapping = SecretKeySpec(ByteArray(32) { it.toByte() }, "AES")
        val vault = EncryptedFileRecoveryMaterialVault(directory, AesGcmEnvelopeCipher(key = { wrapping })); val scope = "a".repeat(64)
        val agreement = vault.agreementKey(scope, true)!!; assertEquals(agreement, vault.agreementKey(scope, false))
        val requester = vault.requesterKey(scope, true)!!; assertEquals(requester, vault.requesterKey(scope, false))
        val share = MemberRecoveryShares.split(ByteArray(32) { it.toByte() }).first(); vault.saveDeviceShare(scope, 1, share); assertEquals(share, vault.deviceShare(scope, 1))
        val hosted = directory.listFiles()!!.flatMap { it.readBytes().asIterable() }.toByteArray().toString(Charsets.UTF_8)
        assertFalse(hosted.contains(agreement.publicKey)); assertFalse(hosted.contains(MemberPrivateNodeCodec.b64(share.bytes)))
        vault.removeRequesterKey(scope); assertNull(vault.requesterKey(scope, false)); assertNotNull(vault.agreementKey(scope, false))
        val wrong = EncryptedFileRecoveryMaterialVault(directory, AesGcmEnvelopeCipher(key = { SecretKeySpec(ByteArray(32) { 9 }, "AES") }))
        assertThrows(MemberFailure.Storage::class.java) { wrong.agreementKey(scope, false) }
        val other = "b".repeat(64)
        assertNotNull(vault.agreementKey(other, true))
        vault.saveDeviceShare(other, 2, share)
        vault.removeAll(scope)
        vault.removeAll(scope)
        assertNull(vault.agreementKey(scope, false))
        assertNull(vault.deviceShare(scope, 1))
        assertNotNull(vault.agreementKey(other, false))
        assertEquals(share, vault.deviceShare(other, 2))
        directory.deleteRecursively()
    }

    @Test fun `a mistyped helper fingerprint stops recovery before key or share use`() = runBlocking {
        val directory = Files.createTempDirectory("atarasy-recovery-fingerprint-").toFile()
        try {
            val recoverer = root.getValue("recovererSession").jsonObject.getValue("household").jsonPrimitive.content
            val (service, transport) = service(owner, listOf(
                response("/member/recovery/configuration", root.getValue("configured")),
                response("/member/recovery/participant", root.getValue("participant")),
                response("/member/recovery/configuration", root.getValue("configured")),
                response("/member/recovery/configuration", root.getValue("configured")),
            ))
            val wrapping = AesGcmEnvelopeCipher { SecretKeySpec(ByteArray(32), "AES") }
            val unusedSessions = MemberSessionClient(environment, DecisionTransport(ArrayDeque()), DecisionVault(null))
            val node = MemberPrivateNode(environment, MemberPrivateNodeRemote(unusedSessions), EncryptedFilePrivateNodeKeyVault(directory, wrapping))
            val passkeys = object : PasskeyAuthorizer {
                override suspend fun authenticate(serverRequestJson: String): PasskeyResult = error("Confirmation must precede a passkey prompt")
            }
            val flow = MemberRecoveryFlow(environment, service, node, passkeys, EncryptedFileRecoveryMaterialVault(directory, wrapping), "local-test-channel")

            assertEquals(MemberRecoveryActionResult.FingerprintMismatch, flow.configure(owner, recoverer, "mistyped"))
            assertEquals(MemberRecoveryActionResult.FingerprintMismatch, flow.beginLostDeviceRecovery(owner, "mistyped"))
            val completed = MemberRecoveryWire.request(root.getValue("completed"), owner.household)
            assertEquals(MemberRecoveryActionResult.FingerprintMismatch, flow.finish(owner, completed, "mistyped"))
            assertEquals(listOf("/auth/session", "/member/recovery/configuration", "/member/recovery/participant",
                "/member/recovery/configuration", "/member/recovery/configuration"), transport.requests.map { it.path })
            assertTrue(directory.listFiles()!!.isEmpty())
        } finally {
            directory.deleteRecursively()
        }
        Unit
    }

    @Test fun `a confirmed fingerprint permits a new request for the configured policy`() = runBlocking {
        val directory = Files.createTempDirectory("atarasy-recovery-policy-").toFile()
        try {
            val wrapping = AesGcmEnvelopeCipher { SecretKeySpec(ByteArray(32), "AES") }
            val materials = EncryptedFileRecoveryMaterialVault(directory, wrapping)
            val requester = checkNotNull(materials.requesterKey(MemberPrivateNodeCodec.scope(environment, owner.household), create = true))
            val configured = root.getValue("configured")
            val policy = MemberRecoveryWire.configuration(configured.toString().toByteArray(), owner.household)
            val created = JsonObject(root.getValue("created").jsonObject + ("requesterPublicKey" to JsonPrimitive(requester.publicKey)))
            val (service, transport) = service(owner, listOf(
                response("/member/recovery/configuration", configured),
                response("/member/recovery/requests", created, 201),
            ))
            val unusedSessions = MemberSessionClient(environment, DecisionTransport(ArrayDeque()), DecisionVault(null))
            val node = MemberPrivateNode(environment, MemberPrivateNodeRemote(unusedSessions), EncryptedFilePrivateNodeKeyVault(directory, wrapping))
            val passkeys = object : PasskeyAuthorizer {
                override suspend fun authenticate(serverRequestJson: String): PasskeyResult = error("This step does not require a passkey prompt")
            }
            val flow = MemberRecoveryFlow(environment, service, node, passkeys, materials, "local-test-channel")
            assertTrue(flow.beginLostDeviceRecovery(owner, checkNotNull(policy.recovererKeyDigest)) is MemberRecoveryActionResult.Completed)
            assertEquals(listOf("/auth/session", "/member/recovery/configuration", "/member/recovery/requests"), transport.requests.map { it.path })
        } finally {
            directory.deleteRecursively()
        }
    }
}
