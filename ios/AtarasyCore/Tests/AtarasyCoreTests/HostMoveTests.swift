import CryptoKit
import Foundation
import os
import XCTest
@testable import AtarasyCore

private final class HostMoveVault: MemberSessionVault, @unchecked Sendable {
    private let lock = NSLock(); private var values: [String: StoredMemberSession] = [:]
    private func key(_ environment: MemberEnvironment, _ household: String) -> String { environment.origin.absoluteString + "|" + household }
    func load(environment: MemberEnvironment, household: String) throws -> StoredMemberSession? { lock.withLock { values[key(environment, household)] } }
    func save(_ session: StoredMemberSession, environment: MemberEnvironment) throws { lock.withLock { values[key(environment, session.info.household)] = session } }
    func remove(environment: MemberEnvironment, household: String) throws { _ = lock.withLock { values.removeValue(forKey: key(environment, household)) } }
}
private final class HostMoveJournal: MemberHostMoveJournal, Sendable {
    private let bytes = OSAllocatedUnfairLock<Data?>(initialState: nil)
    func pendingHostMove(environment: MemberEnvironment) throws -> PendingMemberHostMove? {
        try bytes.withLock { value in try value.map { try JSONDecoder().decode(PendingMemberHostMove.self, from: $0) } }
    }
    func saveHostMove(environment: MemberEnvironment, record: PendingMemberHostMove) throws {
        let encoded = try JSONEncoder().encode(record)
        bytes.withLock { $0 = encoded }
    }
    func forgetHostMove(environment: MemberEnvironment, move: String) throws {
        bytes.withLock { $0 = nil }
    }
}
private struct HostMoveKeyVault: MemberOperationKeyVault {
    func key(scope: String, create: Bool) throws -> Data? { nil }
    func install(key: Data, scope: String) throws { throw MemberFailure.storage }
}
@MainActor private final class HostMovePasskey: MemberPasskeyAuthorising {
    func authorise(_ ceremony: MemberCeremony, kind: NativePasskeyOptions.Kind) async throws -> MemberPasskeyResponse {
        .assertion(id: "YQ", clientDataJSON: "Yg", authenticatorData: "Yw", signature: "ZA", userHandle: "ZQ")
    }
}

private actor HostMoveTransport: MemberHTTPTransport {
    struct Reply: Sendable { let status: Int; let data: Data }
    var replies: [Reply]; var requests: [URLRequest] = []
    init(_ replies: [Reply]) { self.replies = replies }
    func send(_ request: URLRequest) async throws -> MemberHTTPReply {
        requests.append(request); guard !replies.isEmpty else { throw MemberFailure.unavailable }; let reply = replies.removeFirst()
        return .init(url: request.url!, status: reply.status, contentType: "application/json", cacheControl: "no-store", data: reply.data)
    }
    func requestCount() -> Int { requests.count }
}

@MainActor final class HostMoveTests: XCTestCase {
    private let household = "key:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
    private let token = "amr1_" + String(repeating: "A", count: 43)
    private let sourceProof = PasskeyBytes.encode(Data(repeating: 4, count: 64))
    private let targetProof = PasskeyBytes.encode(Data(repeating: 5, count: 64))
    private func data(_ value: Any) throws -> Data { try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]) }
    private func b64(_ data: Data) -> String { PasskeyBytes.encode(data) }
    private func ceremony(_ origin: String, receipt: [String: Any]? = nil) -> [String: Any] {
        var result: [String: Any] = ["profile": receipt == nil ? "atarasy.member-host-retirement-review.1" : "atarasy.member-host-import-attestation-review.1", "id": "22222222-2222-4222-8222-222222222222", "expiresAt": 2000, "publicKey": ["challenge": b64(Data(repeating: 3, count: 32)), "rpId": URL(string: origin)!.host!, "timeout": 1000, "userVerification": "required", "allowCredentials": [["type": "public-key", "id": "YQ"]]]]
        if let receipt { result["receipt"] = receipt } else { result["move"] = ["id": "11111111-1111-4111-8111-111111111111", "household": household, "targetOrigin": "https://target.example"]; result["attestation"] = NSNull(); result["receiptDigest"] = String(repeating: "D", count: 43) }
        return result
    }
    func testCapturedHostMoveWireRequiresTargetAttestationBeforeSourceRetirement() async throws {
        let sourceEnvironment = try MemberEnvironment(name: "test", origin: URL(string: "https://source.example")!), targetEnvironment = try MemberEnvironment(name: "test", origin: URL(string: "https://target.example")!), session = MemberSessionInfo(id: "session", household: household, presenters: [], expiresAt: 5000)
        let record: [String: Any] = ["id": "33333333-3333-4333-8333-333333333333", "revision": 1, "updatedAt": 1000, "envelope": ["profile": "atarasy.private-node-record.1", "nonce": b64(Data(repeating: 1, count: 12)), "ciphertext": b64(Data(repeating: 2, count: 32))]]
        let archive: [String: Any] = ["profile": "atarasy.member-host-archive.1", "move": "11111111-1111-4111-8111-111111111111", "household": household, "sourceOrigin": sourceEnvironment.origin.absoluteString, "targetOrigin": targetEnvironment.origin.absoluteString, "exportedAt": 1000, "node": [:], "privateRecords": [record], "recovery": ["profile": "atarasy.member-recovery-move.1", "keys": [], "configurations": [], "requests": [], "logs": []]]
        let archiveBytes = try data(archive), encoded = b64(archiveBytes), digest = b64(Data(SHA256.hash(data: archiveBytes)))
        let moved = try JSONDecoder().decode([MemberPrivateNodeRecord].self, from: try data([record])); XCTAssertEqual(moved.count, 1)
        let exportReply: [String: Any] = ["profile": "atarasy.member-host-export.1", "id": archive["move"]!, "household": household, "sourceOrigin": sourceEnvironment.origin.absoluteString, "targetOrigin": targetEnvironment.origin.absoluteString, "digest": digest, "archive": encoded, "createdAt": 1000, "sourceProof": sourceProof]
        let receipt: [String: Any] = ["profile": "atarasy.member-host-import-receipt.1", "move": archive["move"]!, "household": household, "sourceOrigin": sourceEnvironment.origin.absoluteString, "targetOrigin": targetEnvironment.origin.absoluteString, "archiveDigest": digest, "nodeDigest": String(repeating: "a", count: 64), "privateRecords": 1, "importedAt": 1001]
        let assertion = MemberPasskeyResponse.assertion(id: "YQ", clientDataJSON: "Yg", authenticatorData: "Yw", signature: "ZA", userHandle: "ZQ"), assertionObject = try JSONSerialization.jsonObject(with: JSONEncoder().encode(assertion))
        let attestation: [String: Any] = ["profile": "atarasy.member-host-import-attestation.1", "receipt": receipt, "proof": ["credential": "YQ", "assertion": assertionObject], "targetProof": targetProof]
        var retirementReview = ceremony(sourceEnvironment.origin.absoluteString); retirementReview["attestation"] = attestation
        retirementReview["move"] = ["id": archive["move"]!, "household": household, "sourceOrigin": sourceEnvironment.origin.absoluteString, "targetOrigin": targetEnvironment.origin.absoluteString, "digest": digest, "state": "prepared"]
        let retirement: [String: Any] = ["profile": "atarasy.member-host-retirement.1", "move": archive["move"]!, "household": household, "targetOrigin": targetEnvironment.origin.absoluteString, "archiveDigest": digest, "receiptDigest": String(repeating: "D", count: 43), "retiredAt": 1002]
        let protocolVersion = "atarasy.member-host-move.2"
        let sourceProtocol = try data(["protocol": protocolVersion, "peerOrigin": targetEnvironment.origin.absoluteString])
        let targetProtocol = try data(["protocol": protocolVersion, "peerOrigin": sourceEnvironment.origin.absoluteString])
        let sourceTransport = HostMoveTransport([.init(status: 200, data: try JSONEncoder().encode(session)), .init(status: 200, data: sourceProtocol), .init(status: 201, data: try data(exportReply)), .init(status: 200, data: try data(retirementReview)), .init(status: 200, data: try data(retirement)), .init(status: 200, data: try data(["outcome": "retired", "proof": sourceProof]))])
        let targetTransport = HostMoveTransport([.init(status: 200, data: try JSONEncoder().encode(session)), .init(status: 200, data: targetProtocol), .init(status: 201, data: try data(receipt)), .init(status: 200, data: try data(ceremony(targetEnvironment.origin.absoluteString, receipt: receipt))), .init(status: 200, data: try data(attestation)), .init(status: 200, data: try data(attestation)), .init(status: 204, data: Data())])
        let vault = HostMoveVault(); try vault.save(.init(token: token, info: session), environment: sourceEnvironment); try vault.save(.init(token: token, info: session), environment: targetEnvironment)
        let source = MemberClient(environment: sourceEnvironment, transport: sourceTransport, vault: vault, now: { 1000 }, fencedHostMove: true), target = MemberClient(environment: targetEnvironment, transport: targetTransport, vault: vault, now: { 1000 }, fencedHostMove: true); _ = try await source.restore(household: household); _ = try await target.restore(household: household)
        try await source.verifyHostMoveProtocol(peer: targetEnvironment, household: household)
        try await target.verifyHostMoveProtocol(peer: sourceEnvironment, household: household)
        let exported = try await source.exportHostMove(to: targetEnvironment); XCTAssertEqual(exported.privateRecords.count, 1); XCTAssertEqual(exported.sourceProof, sourceProof)
        let imported = try await target.importHostMove(exported, privateRecords: moved); XCTAssertEqual(imported.archiveDigest, digest)
        let proofReview = try await target.prepareHostImportAttestation(digest: digest), proof = try await target.attestHostImport(proofReview, assertion: assertion)
        let prepared = try await source.prepareHostRetirement(move: exported.id, attestation: proof), retired = try await source.retireHost(prepared, assertion: assertion); XCTAssertEqual(retired.targetOrigin, targetEnvironment.origin.absoluteString)
        let recovered = try await target.recoverHostImportAttestation(imported, credential: assertion.id)
        XCTAssertEqual(recovered.wire, proof.wire)
        let terminal = try await source.hostTerminalProof(recovered)
        XCTAssertEqual(terminal.outcome, .retired)
        try await target.releaseHostImport(terminal)
        let sourceRequests = await sourceTransport.requests, targetRequests = await targetTransport.requests
        XCTAssertEqual(sourceRequests.map { $0.url!.path }, ["/auth/session", "/member/host-move/protocol", "/member/host-move/export", "/member/host-move/11111111-1111-4111-8111-111111111111/retirement/prepare", "/member/host-move/11111111-1111-4111-8111-111111111111/retirement/retire", "/member/host-move/11111111-1111-4111-8111-111111111111/terminal"])
        XCTAssertEqual(targetRequests.map { $0.url!.path }, ["/auth/session", "/member/host-move/protocol", "/member/host-move/import", "/member/host-move/imports/\(digest)/prepare", "/member/host-move/imports/\(digest)/attest", "/member/host-move/imports/\(digest)/attest", "/member/host-move/imports/\(digest)/release"])
        XCTAssertEqual(sourceRequests.last?.value(forHTTPHeaderField: "Authorization"), nil)
        XCTAssertEqual(targetRequests[5].httpMethod, "GET")
        XCTAssertEqual(targetRequests.last?.value(forHTTPHeaderField: "Authorization"), "Bearer " + token)
        let exportBody = try JSONSerialization.jsonObject(with: sourceRequests[2].httpBody!) as? [String: Any]
        let attestBody = try JSONSerialization.jsonObject(with: targetRequests[4].httpBody!) as? [String: Any]
        XCTAssertEqual(exportBody?["protocol"] as? String, protocolVersion)
        XCTAssertEqual(attestBody?["protocol"] as? String, protocolVersion)
        let importBody = try JSONSerialization.jsonObject(with: targetRequests[2].httpBody!) as? [String: Any]
        XCTAssertEqual(importBody?["protocol"] as? String, protocolVersion)
        XCTAssertEqual(importBody?["sourceProof"] as? String, sourceProof)
        let retirementBody = try JSONSerialization.jsonObject(with: sourceRequests[4].httpBody!) as? [String: Any]
        let submittedAttestation = retirementBody?["attestation"] as? [String: Any]
        XCTAssertEqual(submittedAttestation?["targetProof"] as? String, targetProof)
    }
    func testPendingHostMoveResumesWithoutSourceSignInAfterReleaseResponseIsLost() async throws {
        let sourceEnvironment = try MemberEnvironment(name: "test", origin: URL(string: "https://source.example")!)
        let targetEnvironment = try MemberEnvironment(name: "test", origin: URL(string: "https://target.example")!)
        let receipt = MemberHostImportReceipt(profile: "atarasy.member-host-import-receipt.1", move: "11111111-1111-4111-8111-111111111111",
                                              household: household, sourceOrigin: sourceEnvironment.origin.absoluteString, targetOrigin: targetEnvironment.origin.absoluteString,
                                              archiveDigest: String(repeating: "A", count: 43), nodeDigest: String(repeating: "a", count: 64), privateRecords: 1, importedAt: 1001)
        let credentials = HostMovePasskey()
        let session = MemberSessionInfo(id: "session", household: household, presenters: [], expiresAt: 5000)
        let login = MemberCeremony(id: "22222222-2222-4222-8222-222222222222", expiresAt: 2000, publicKey: [
            "challenge": .string(String(repeating: "A", count: 43)), "rpId": .string("target.example"),
            "userVerification": .string("required"), "allowCredentials": .array([])
        ])
        let assertion = try await credentials.authorise(login, kind: .assertion)
        let attestation: [String: Any] = ["profile": "atarasy.member-host-import-attestation.1",
                                         "receipt": try JSONSerialization.jsonObject(with: JSONEncoder().encode(receipt)),
                                         "proof": ["credential": assertion.id, "assertion": try JSONSerialization.jsonObject(with: JSONEncoder().encode(assertion))],
                                         "targetProof": targetProof]
        let lookup = HostMoveTransport.Reply(status: 200, data: try data(["outcome": "retired", "proof": sourceProof]))
        let loginReplies: [HostMoveTransport.Reply] = [
            .init(status: 200, data: try data(["id": login.id, "expiresAt": login.expiresAt, "publicKey": JSONSerialization.jsonObject(with: JSONEncoder().encode(login.publicKey))])),
            .init(status: 200, data: try data(["id": session.id, "token": token, "expiresAt": session.expiresAt])),
            .init(status: 200, data: try JSONEncoder().encode(session))
        ]
        let journal = HostMoveJournal(), vault = HostMoveVault()
        try journal.saveHostMove(environment: sourceEnvironment, record: .init(receipt: receipt, credential: assertion.id, attestation: nil))
        try vault.save(.init(token: token, info: session), environment: sourceEnvironment)
        func flow(source: HostMoveTransport, target: HostMoveTransport) -> MemberHostMoveFlow {
            let sourceClient = MemberClient(environment: sourceEnvironment, transport: source, vault: vault, now: { 1000 })
            let targetClient = MemberClient(environment: targetEnvironment, transport: target, vault: TransientMemberSessionVault(), now: { 1000 })
            return MemberHostMoveFlow(sourceEnvironment: sourceEnvironment, targetEnvironment: targetEnvironment,
                                      source: sourceClient, target: targetClient,
                                      sourceNode: MemberPrivateNode(environment: sourceEnvironment, service: sourceClient, vault: HostMoveKeyVault()),
                                      targetNode: MemberPrivateNode(environment: targetEnvironment, service: targetClient, vault: HostMoveKeyVault()),
                                      sourcePasskeys: credentials, targetPasskeys: credentials, journal: journal)
        }
        let firstSource = HostMoveTransport([lookup])
        let firstTarget = HostMoveTransport(loginReplies + [.init(status: 200, data: try data(attestation))])
        let initial = flow(source: firstSource, target: firstTarget)
        XCTAssertEqual(initial.canResume, true)
        await initial.resumePendingMove()
        XCTAssertEqual(initial.phase, .unresolved)
        XCTAssertEqual(try journal.pendingHostMove(environment: sourceEnvironment)?.attestation != nil, true)
        XCTAssertEqual(try vault.load(environment: sourceEnvironment, household: household)?.info, session)
        XCTAssertEqual(try TransientMemberSessionVault().load(environment: targetEnvironment, household: household)?.info, nil)
        let failedTargetRequests = await firstTarget.requests
        XCTAssertEqual(failedTargetRequests.last?.url?.path, "/auth/logout")
        XCTAssertEqual(failedTargetRequests.last?.value(forHTTPHeaderField: "Authorization"), "Bearer " + token)

        let nextSource = HostMoveTransport([lookup])
        let nextTarget = HostMoveTransport(loginReplies + [.init(status: 204, data: Data()), .init(status: 204, data: Data())])
        let restarted = flow(source: nextSource, target: nextTarget)
        restarted.setSession(.init(id: "other", household: "other", presenters: [], expiresAt: 5000))
        await restarted.resumePendingMove()
        let blockedCount = await nextTarget.requestCount()
        XCTAssertEqual(blockedCount, 0)
        restarted.setSession(nil)
        await restarted.resumePendingMove()
        XCTAssertEqual(restarted.phase, .completed)
        XCTAssertEqual(try journal.pendingHostMove(environment: sourceEnvironment)?.receipt, nil)
        XCTAssertEqual(try vault.load(environment: sourceEnvironment, household: household)?.info, nil)
        let sourceRequests = await nextSource.requests
        XCTAssertEqual(sourceRequests.count, 1)
        XCTAssertEqual(sourceRequests.last?.value(forHTTPHeaderField: "Authorization"), nil)
        let targetRequests = await nextTarget.requests
        XCTAssertEqual(targetRequests.last?.url?.path, "/auth/logout")
        XCTAssertEqual(targetRequests.dropLast().last?.url?.path, "/member/host-move/imports/\(receipt.archiveDigest)/release")
    }

    func testCorruptArchiveDigestNeverReachesTargetImport() async throws {
        let environment = try MemberEnvironment(name: "test", origin: URL(string: "https://source.example")!), target = try MemberEnvironment(name: "test", origin: URL(string: "https://target.example")!), session = MemberSessionInfo(id: "session", household: household, presenters: [], expiresAt: 5000), vault = HostMoveVault(); try vault.save(.init(token: token, info: session), environment: environment)
        let malformed: [String: Any] = ["profile": "atarasy.member-host-export.1", "id": "11111111-1111-4111-8111-111111111111", "household": household, "sourceOrigin": environment.origin.absoluteString, "targetOrigin": target.origin.absoluteString, "digest": String(repeating: "A", count: 43), "archive": b64(Data("{}".utf8)), "createdAt": 1000, "sourceProof": sourceProof]
        let transport = HostMoveTransport([.init(status: 200, data: try JSONEncoder().encode(session)), .init(status: 201, data: try data(malformed))]), client = MemberClient(environment: environment, transport: transport, vault: vault, now: { 1000 }); _ = try await client.restore(household: household)
        do { _ = try await client.exportHostMove(to: target); XCTFail("Expected corrupt archive refusal") } catch {}
        let count = await transport.requestCount(); XCTAssertEqual(count, 2)
    }

    func testHostExportRefusesMissingProofAndRecoveryRecords() async throws {
        let source = try MemberEnvironment(name: "test", origin: URL(string: "https://source.example")!)
        let target = try MemberEnvironment(name: "test", origin: URL(string: "https://target.example")!)
        let session = MemberSessionInfo(id: "session", household: household, presenters: [], expiresAt: 5000)
        let move = "11111111-1111-4111-8111-111111111111"
        for includeProof in [false, true] {
            let keys = includeProof ? ["fixture"] : []
            let archive = try data(["profile": "atarasy.member-host-archive.1", "move": move, "household": household,
                                    "sourceOrigin": source.origin.absoluteString, "targetOrigin": target.origin.absoluteString,
                                    "exportedAt": 1000, "node": [:], "privateRecords": [],
                                    "recovery": ["profile": "atarasy.member-recovery-move.1", "keys": keys, "configurations": [], "requests": [], "logs": []]])
            var reply: [String: Any] = ["profile": "atarasy.member-host-export.1", "id": move, "household": household,
                                        "sourceOrigin": source.origin.absoluteString, "targetOrigin": target.origin.absoluteString,
                                        "createdAt": 1000, "digest": b64(Data(SHA256.hash(data: archive))), "archive": b64(archive)]
            if includeProof { reply["sourceProof"] = sourceProof }
            let transport = HostMoveTransport([.init(status: 200, data: try JSONEncoder().encode(session)), .init(status: 201, data: try data(reply))])
            let vault = HostMoveVault(); try vault.save(.init(token: token, info: session), environment: source)
            let client = MemberClient(environment: source, transport: transport, vault: vault, now: { 1000 })
            _ = try await client.restore(household: household)
            do { _ = try await client.exportHostMove(to: target); XCTFail("Expected export refusal") }
            catch MemberFailure.malformed { }
            let count = await transport.requestCount(); XCTAssertEqual(count, 2)
        }
    }
}
