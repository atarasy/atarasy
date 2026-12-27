package dev.atarasy.prototype

import java.nio.file.Files
import java.security.MessageDigest
import javax.crypto.spec.SecretKeySpec
import java.util.Base64
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class MemberHostMoveServiceTest {
    private val source = MemberEnvironment.create("source", "https://source.example")
    private val target = MemberEnvironment.create("target", "https://target.example")
    private val household = "key:" + "A".repeat(43)
    private val info = MemberSessionInfo("session", household, emptyList(), 1_800_000_100_000)
    private val token = "amr1_" + "A".repeat(43)
    private val move = "11111111-1111-4111-8111-111111111111"
    private val credential = "YQ"
    private val sourceProof = MemberPrivateNodeCodec.b64(ByteArray(64) { 4 })
    private val targetProof = MemberPrivateNodeCodec.b64(ByteArray(64) { 5 })
    private val record = MemberPrivateNodeRecord(
        "33333333-3333-4333-8333-333333333333", 1, 1_800_000_000_000,
        MemberPrivateNodeEnvelope(nonce = MemberPrivateNodeCodec.b64(ByteArray(12) { 1 }), ciphertext = MemberPrivateNodeCodec.b64(ByteArray(32) { 2 })),
    )

    private fun sessionJson() = buildJsonObject {
        put("id", JsonPrimitive(info.id)); put("household", JsonPrimitive(info.household)); put("presenters", buildJsonArray {}); put("expiresAt", JsonPrimitive(info.expiresAt))
    }
    private fun response(environment: MemberEnvironment, path: String, value: JsonObject, status: Int = 200) =
        MemberHttpResponse(environment.origin + path, environment.origin + path, status, "application/json", "no-store", value.toString().toByteArray())
    private fun client(environment: MemberEnvironment, replies: List<MemberHttpResponse>, fenced: Boolean = false): Pair<MemberHostMoveService, DecisionTransport> {
        val transport = DecisionTransport(ArrayDeque(listOf(response(environment, "/auth/session", sessionJson())) + replies))
        val sessions = MemberSessionClient(environment, transport, DecisionVault(StoredMemberSession(token, info))) { 1_800_000_000_000 }
        runBlocking { sessions.restore(household) }
        return MemberHostMoveService(environment, sessions, now = { 1_800_000_000_000 }, fencedHostMove = fenced) to transport
    }
    private fun ceremony(profile: String, receipt: JsonObject? = null, attestation: JsonObject? = null): JsonObject = buildJsonObject {
        put("profile", JsonPrimitive(profile))
        if (receipt != null) put("receipt", receipt)
        if (attestation != null) {
            put("move", buildJsonObject {
                put("id", JsonPrimitive(move)); put("household", JsonPrimitive(household)); put("sourceOrigin", JsonPrimitive(source.origin)); put("targetOrigin", JsonPrimitive(target.origin))
                put("digest", JsonPrimitive(attestation.getValue("receipt").jsonObject.getValue("archiveDigest").jsonPrimitive.content)); put("state", JsonPrimitive("prepared")); put("createdAt", JsonPrimitive(1_800_000_000_000)); put("retiredAt", kotlinx.serialization.json.JsonNull); put("receiptDigest", kotlinx.serialization.json.JsonNull)
            })
            put("attestation", attestation); put("receiptDigest", JsonPrimitive("D".repeat(43)))
        }
        put("id", JsonPrimitive("22222222-2222-4222-8222-222222222222")); put("expiresAt", JsonPrimitive(1_800_000_001_000))
        put("publicKey", buildJsonObject {
            put("challenge", JsonPrimitive(MemberPrivateNodeCodec.b64(ByteArray(32) { 3 }))); put("rpId", JsonPrimitive(if (receipt == null && attestation != null) source.relyingPartyId else target.relyingPartyId))
            put("timeout", JsonPrimitive(1_000)); put("userVerification", JsonPrimitive("required")); put("allowCredentials", buildJsonArray { add(buildJsonObject { put("type", JsonPrimitive("public-key")); put("id", JsonPrimitive(credential)) }) })
        })
    }
    private fun assertion(environment: MemberEnvironment): String {
        val client = buildJsonObject { put("type", JsonPrimitive("webauthn.get")); put("challenge", JsonPrimitive(MemberPrivateNodeCodec.b64(ByteArray(32) { 3 }))); put("origin", JsonPrimitive(environment.origin)) }
        return buildJsonObject {
            put("id", JsonPrimitive(credential)); put("rawId", JsonPrimitive(credential)); put("type", JsonPrimitive("public-key")); put("response", buildJsonObject {
                put("clientDataJSON", JsonPrimitive(Base64.getUrlEncoder().withoutPadding().encodeToString(client.toString().toByteArray()))); put("authenticatorData", JsonPrimitive("YQ")); put("signature", JsonPrimitive("YQ")); put("userHandle", kotlinx.serialization.json.JsonNull)
            })
        }.toString()
    }

    private fun archive(recovery: JsonObject) = buildJsonObject {
        put("profile", JsonPrimitive("atarasy.member-host-archive.1")); put("move", JsonPrimitive(move)); put("household", JsonPrimitive(household)); put("sourceOrigin", JsonPrimitive(source.origin)); put("targetOrigin", JsonPrimitive(target.origin)); put("exportedAt", JsonPrimitive(1_800_000_000_000))
        put("node", buildJsonObject {}); put("privateRecords", buildJsonArray { add(MemberHostMoveWire.recordJson(record)) }); put("recovery", recovery)
    }

    private fun recovery(hasRecords: Boolean = false) = buildJsonObject {
        put("profile", JsonPrimitive("atarasy.member-recovery-move.1"))
        for (field in listOf("keys", "configurations", "requests", "logs")) {
            put(field, buildJsonArray { if (field == "keys" && hasRecords) add(JsonPrimitive("fixture")) })
        }
    }

    private fun exported(archive: JsonObject, proof: String? = sourceProof): JsonObject {
        val bytes = archive.toString().toByteArray()
        return buildJsonObject {
            put("profile", JsonPrimitive("atarasy.member-host-export.1")); put("id", JsonPrimitive(move)); put("household", JsonPrimitive(household)); put("sourceOrigin", JsonPrimitive(source.origin)); put("targetOrigin", JsonPrimitive(target.origin))
            put("digest", JsonPrimitive(MemberPrivateNodeCodec.b64(MessageDigest.getInstance("SHA-256").digest(bytes))))
            put("archive", JsonPrimitive(MemberPrivateNodeCodec.b64(bytes))); put("createdAt", JsonPrimitive(1_800_000_000_000))
            proof?.let { put("sourceProof", JsonPrimitive(it)) }
        }
    }

    @Test fun `archive import attestation and retirement keep exact host boundaries`() = runBlocking {
        val exportReply = exported(archive(recovery()))
        val digest = exportReply.getValue("digest").jsonPrimitive.content
        val receipt = buildJsonObject {
            put("profile", JsonPrimitive("atarasy.member-host-import-receipt.1")); put("move", JsonPrimitive(move)); put("household", JsonPrimitive(household)); put("sourceOrigin", JsonPrimitive(source.origin)); put("targetOrigin", JsonPrimitive(target.origin)); put("archiveDigest", JsonPrimitive(digest)); put("nodeDigest", JsonPrimitive("a".repeat(64))); put("privateRecords", JsonPrimitive(1)); put("importedAt", JsonPrimitive(1_800_000_000_001))
        }
        val targetAssertion = MemberHostMoveWire.objectOf(assertion(target)); val attestation = buildJsonObject {
            put("profile", JsonPrimitive("atarasy.member-host-import-attestation.1")); put("receipt", receipt); put("proof", buildJsonObject { put("credential", JsonPrimitive(credential)); put("assertion", targetAssertion) })
            put("targetProof", JsonPrimitive(targetProof))
        }
        val retirement = buildJsonObject {
            put("profile", JsonPrimitive("atarasy.member-host-retirement.1")); put("move", JsonPrimitive(move)); put("household", JsonPrimitive(household)); put("targetOrigin", JsonPrimitive(target.origin)); put("archiveDigest", JsonPrimitive(digest)); put("receiptDigest", JsonPrimitive("D".repeat(43))); put("retiredAt", JsonPrimitive(1_800_000_000_002))
        }
        val protocolVersion = JsonPrimitive("atarasy.member-host-move.2")
        fun negotiation(peer: MemberEnvironment) = JsonObject(mapOf("protocol" to protocolVersion, "peerOrigin" to JsonPrimitive(peer.origin)))
        val (sourceService, sourceTransport) = client(source, listOf(
            response(source, "/member/host-move/protocol", negotiation(target)),
            response(source, "/member/host-move/export", exportReply, 201), response(source, "/member/host-move/$move/retirement/prepare", ceremony("atarasy.member-host-retirement-review.1", attestation = attestation)), response(source, "/member/host-move/$move/retirement/retire", retirement),
            response(source, "/member/host-move/$move/terminal", JsonObject(mapOf("outcome" to JsonPrimitive("retired"), "proof" to JsonPrimitive(sourceProof)))),
        ), fenced = true)
        val (targetService, targetTransport) = client(target, listOf(
            response(target, "/member/host-move/protocol", negotiation(source)),
            response(target, "/member/host-move/import", receipt, 201), response(target, "/member/host-move/imports/$digest/prepare", ceremony("atarasy.member-host-import-attestation-review.1", receipt = receipt)), response(target, "/member/host-move/imports/$digest/attest", attestation),
            response(target, "/member/host-move/imports/$digest/attest", attestation),
            MemberHttpResponse(target.origin + "/member/host-move/imports/$digest/release", target.origin + "/member/host-move/imports/$digest/release", 204, null, "no-store", byteArrayOf()),
        ), fenced = true)
        sourceService.verifyProtocol(target, household)
        targetService.verifyProtocol(source, household)
        val exported = sourceService.export(target); assertEquals(listOf(record), exported.privateRecords)
        assertEquals(sourceProof, exported.sourceProof)
        assertEquals(digest, targetService.import(exported, listOf(record)).archiveDigest)
        val review = targetService.prepareImportAttestation(digest); val proof = targetService.attest(review, assertion(target)); assertEquals(review.receipt, proof.receipt)
        val prepared = sourceService.prepareRetirement(move, proof); assertEquals(target.origin, prepared.targetOrigin)
        assertEquals(target.origin, sourceService.retire(prepared, assertion(source)).targetOrigin)
        val recovered = targetService.recoverAttestation(review.receipt, credential)
        assertEquals(proof.wire, recovered.wire)
        val terminal = sourceService.terminalProof(recovered)
        assertEquals(MemberHostTerminalOutcome.RETIRED, terminal.outcome)
        targetService.releaseImport(terminal)
        assertEquals(null, sourceTransport.requests.last().token)
        assertEquals(null, targetTransport.requests[5].body)
        assertEquals(token, targetTransport.requests.last().token)
        assertEquals(listOf("/auth/session", "/member/host-move/protocol", "/member/host-move/export", "/member/host-move/$move/retirement/prepare", "/member/host-move/$move/retirement/retire", "/member/host-move/$move/terminal"), sourceTransport.requests.map { it.path })
        assertEquals(listOf("/auth/session", "/member/host-move/protocol", "/member/host-move/import", "/member/host-move/imports/$digest/prepare", "/member/host-move/imports/$digest/attest", "/member/host-move/imports/$digest/attest", "/member/host-move/imports/$digest/release"), targetTransport.requests.map { it.path })
        val exportBody = MemberHostMoveWire.objectOf(checkNotNull(sourceTransport.requests[2].body))
        val attestBody = MemberHostMoveWire.objectOf(checkNotNull(targetTransport.requests[4].body))
        assertEquals(protocolVersion, exportBody["protocol"])
        assertEquals(protocolVersion, attestBody["protocol"])
        val importBody = MemberHostMoveWire.objectOf(checkNotNull(targetTransport.requests[2].body))
        assertEquals(protocolVersion, importBody["protocol"])
        assertEquals(exportReply["sourceProof"], importBody["sourceProof"])
        val retirementBody = MemberHostMoveWire.objectOf(checkNotNull(sourceTransport.requests[4].body))
        assertEquals(attestation, retirementBody["attestation"])
        assertThrows(MemberFailure.Expired::class.java) { runBlocking { sourceService.importStatus(digest) } }
        Unit
    }

    @Test fun `the encrypted journal resumes after a discarded release response without source sign in`() = runBlocking {
        val directory = Files.createTempDirectory("atarasy-host-move-test-").toFile()
        try {
            val cipher = AesGcmEnvelopeCipher { SecretKeySpec(ByteArray(32) { 7 }, "AES") }
            val vault = EncryptedFileSessionVault(directory, cipher)
            val receipt = MemberHostImportReceipt("atarasy.member-host-import-receipt.1", move, household, source.origin, target.origin,
                "A".repeat(43), "a".repeat(64), 1, 1_800_000_000_001)
            val attestation = buildJsonObject {
                put("profile", JsonPrimitive("atarasy.member-host-import-attestation.1"))
                put("receipt", MemberHostMoveWire.receiptJson(receipt))
                put("proof", buildJsonObject { put("credential", JsonPrimitive(credential)); put("assertion", MemberHostMoveWire.objectOf(assertion(target))) })
                put("targetProof", JsonPrimitive(targetProof))
            }
            val login = ceremony("unused", receipt = MemberHostMoveWire.receiptJson(receipt))
            val loginOptions = JsonObject(mapOf("id" to login.getValue("id"), "expiresAt" to login.getValue("expiresAt"),
                "publicKey" to JsonObject(login.getValue("publicKey").jsonObject + ("allowCredentials" to buildJsonArray {}))))
            val grant = buildJsonObject { put("id", JsonPrimitive(info.id)); put("token", JsonPrimitive(token)); put("expiresAt", JsonPrimitive(info.expiresAt)) }
            val loginReplies = listOf(response(target, "/auth/login/options", loginOptions), response(target, "/auth/login/verify", grant), response(target, "/auth/session", sessionJson()))
            val terminalPath = "/member/host-move/$move/terminal"
            val terminal = response(source, terminalPath, JsonObject(mapOf("outcome" to JsonPrimitive("retired"), "proof" to JsonPrimitive(sourceProof))))
            val releaseUrl = target.origin + "/member/host-move/imports/${receipt.archiveDigest}/release"
            val passkeys = object : PasskeyAuthorizer {
                override suspend fun authenticate(serverRequestJson: String) = PasskeyResult.Completed(assertion(target))
            }
            val keys = EncryptedFilePrivateNodeKeyVault(java.io.File(directory, "private-keys"), cipher)
            fun flow(journal: EncryptedFileSessionVault, sourceTransport: DecisionTransport, targetTransport: DecisionTransport): MemberHostMoveFlow {
                val sourceSession = MemberSessionClient(source, sourceTransport, journal) { 1_800_000_000_000 }
                val targetSession = MemberSessionClient(target, targetTransport, TransientMemberSessionVault) { 1_800_000_000_000 }
                return MemberHostMoveFlow(
                    target, MemberHostMoveService(source, sourceSession), MemberHostMoveService(target, targetSession),
                    targetSession, MemberPrivateNode(source, MemberPrivateNodeRemote(sourceSession), keys),
                    MemberPrivateNode(target, MemberPrivateNodeRemote(targetSession), keys),
                    MemberOffers(sourceSession), MemberOffers(targetSession), MemberReviews(sourceSession), MemberReviews(targetSession),
                    MemberPermissions(sourceSession), MemberPermissions(targetSession), passkeys, journal,
                )
            }
            vault.save(source, StoredMemberSession(token, info))
            vault.saveHostMove(source, PendingMemberHostMove(receipt, credential))
            val sealed = directory.listFiles()!!.single { it.extension == "move" }.readBytes()
            assertEquals(false, sealed.toString(Charsets.UTF_8).contains(receipt.household))
            assertThrows(MemberFailure.Storage::class.java) {
                vault.saveHostMove(source, PendingMemberHostMove(receipt.copy(move = "99999999-9999-4999-8999-999999999999"), credential))
            }
            val firstSource = DecisionTransport(ArrayDeque(listOf(terminal)))
            val firstTarget = DecisionTransport(ArrayDeque(loginReplies + response(target, "/member/host-move/imports/${receipt.archiveDigest}/attest", attestation)))
            val beginning = flow(vault, firstSource, firstTarget)
            assertEquals(true, beginning.canResume)
            assertEquals(MemberHostMovePhase.UNRESOLVED, beginning.resume().phase)
            assertEquals(releaseUrl, target.origin + firstTarget.requests.dropLast(1).last().path)
            assertEquals("/auth/logout", firstTarget.requests.last().path)
            assertEquals(token, firstTarget.requests.last().token)
            assertEquals(null, TransientMemberSessionVault.load(target, household))
            val reopened = EncryptedFileSessionVault(directory, cipher)
            assertEquals(attestation, reopened.pendingHostMove(source)?.attestation)
            assertEquals(info, reopened.load(source, household)?.info)
            val nextSource = DecisionTransport(ArrayDeque(listOf(terminal)))
            val nextTarget = DecisionTransport(ArrayDeque(loginReplies + MemberHttpResponse(releaseUrl, releaseUrl, 204, null, "no-store", byteArrayOf()) + response(target, "/auth/logout", JsonObject(emptyMap()), 204)))
            val restarted = flow(reopened, nextSource, nextTarget)
            restarted.setSession(info.copy(household = "other"))
            restarted.resume()
            assertEquals(0, nextTarget.requests.size)
            restarted.setSession(null)
            assertEquals(MemberHostMovePhase.COMPLETED, restarted.resume().phase)
            assertEquals(null, reopened.pendingHostMove(source))
            assertEquals(null, reopened.load(source, household))
            assertEquals(listOf(terminalPath), nextSource.requests.map { it.path })
            assertEquals(null, nextSource.requests.single().token)
            assertEquals("/auth/logout", nextTarget.requests.last().path)
            assertEquals(token, nextTarget.requests.last().token)
        } finally {
            directory.deleteRecursively()
        }
    }

    @Test fun `corrupt archive digest stops before any target operation`() = runBlocking {
        val malformed = JsonObject(exported(archive(recovery())) + ("digest" to JsonPrimitive("A".repeat(43))))
        val (service, transport) = client(source, listOf(response(source, "/member/host-move/export", malformed, 201)))
        assertThrows(MemberFailure.Malformed::class.java) { runBlocking { service.export(target) } }
        assertEquals(2, transport.requests.size)
    }

    @Test fun `unsigned malformed or recovery bearing archives are refused at the source response`() {
        val invalidReplies = listOf(
            exported(archive(recovery()), null),
            exported(archive(recovery()), "YQ"),
            exported(archive(recovery(hasRecords = true))),
        )
        for (reply in invalidReplies) {
            val (service, transport) = client(source, listOf(response(source, "/member/host-move/export", reply, 201)))
            assertThrows(MemberFailure.Malformed::class.java) { runBlocking { service.export(target) } }
            assertEquals(2, transport.requests.size)
        }
    }
}
