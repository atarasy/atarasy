import Foundation
import XCTest
@testable import AtarasyCore

private final class LeaveVault: MemberSessionVault, MemberCleanupJournal, MemberLeaveConfirmationJournal, @unchecked Sendable {
    private let lock = NSLock(); private var values: [String: StoredMemberSession] = [:]
    private let cleanup = LeaveCleanupJournal()
    private var confirmations: [String: [MemberLeaveConfirmation]] = [:]
    private var confirmationWritable = true
    private var sessionRemovalWritable = true
    func setSessionRemovalWritable(_ value: Bool) { lock.withLock { sessionRemovalWritable = value } }
    func setConfirmationWritable(_ value: Bool) { lock.withLock { confirmationWritable = value } }
    func pendingLeaveConfirmations(environment: MemberEnvironment) throws -> [MemberLeaveConfirmation] {
        lock.withLock { confirmations[environment.origin.absoluteString, default: []] }
    }
    func saveLeaveConfirmation(environment: MemberEnvironment, record: MemberLeaveConfirmation) throws {
        try lock.withLock {
            guard confirmationWritable else { throw MemberFailure.storage }
            confirmations[environment.origin.absoluteString, default: []].append(record)
        }
    }
    func forgetLeaveConfirmation(environment: MemberEnvironment, preparation: String) throws {
        lock.withLock {
            confirmations[environment.origin.absoluteString, default: []].removeAll { $0.preparation == preparation }
        }
    }
    private func key(_ environment: MemberEnvironment, _ household: String) -> String { environment.origin.absoluteString + "|" + household }
    func load(environment: MemberEnvironment, household: String) throws -> StoredMemberSession? { lock.withLock { values[key(environment, household)] } }
    func save(_ session: StoredMemberSession, environment: MemberEnvironment) throws { lock.withLock { values[key(environment, session.info.household)] = session } }
    func remove(environment: MemberEnvironment, household: String) throws {
        try lock.withLock {
            guard sessionRemovalWritable else { throw MemberFailure.storage }
            values.removeValue(forKey: key(environment, household))
        }
    }
    func pendingCleanup(environment: MemberEnvironment) throws -> String? { try cleanup.pendingCleanup(environment: environment) }
    func recordCleanup(environment: MemberEnvironment, household: String) throws { try cleanup.recordCleanup(environment: environment, household: household) }
    func completeCleanup(environment: MemberEnvironment, household: String) throws { try cleanup.completeCleanup(environment: environment, household: household) }
}
private actor LeaveTransport: MemberHTTPTransport {
    struct Reply: Sendable { let status: Int; let data: Data }
    var replies: [Reply]; var requests: [URLRequest] = []
    private let holdSubmission: Bool
    private var held: CheckedContinuation<Void, Never>?
    private var waiting: CheckedContinuation<Void, Never>?
    init(_ replies: [Reply], holdSubmission: Bool = false) { self.replies = replies; self.holdSubmission = holdSubmission }
    func send(_ request: URLRequest) async throws -> MemberHTTPReply {
        requests.append(request)
        if holdSubmission, request.url?.path == "/member/account/leave/submit" {
            await withCheckedContinuation { held = $0; waiting?.resume(); waiting = nil }
        }
        guard !replies.isEmpty else { throw MemberFailure.unavailable }; let reply = replies.removeFirst()
        return .init(url: request.url!, status: reply.status, contentType: "application/json", cacheControl: "no-store", data: reply.data)
    }
    func paths() -> [String] { requests.map { $0.url!.path } }
    func waitForSubmission() async {
        if held == nil { await withCheckedContinuation { waiting = $0 } }
    }
    func releaseSubmission() { held?.resume(); held = nil }
}

private actor ConfirmationTransport: MemberHTTPTransport {
    enum Lookup { case missing, ambiguous, committed }
    let environment: MemberEnvironment
    let info: MemberSessionInfo
    let vault: LeaveVault
    let preparation = "22222222-2222-4222-8222-222222222222"
    private var receivedDigest: String?
    private(set) var submitted = 0
    private(set) var lookups = 0
    private(set) var matchedSavedIntent = false
    private(set) var allLookupsUnauthenticated = true
    private var lookup = Lookup.missing
    private var otherRefused = false
    init(environment: MemberEnvironment, info: MemberSessionInfo, vault: LeaveVault) {
        self.environment = environment
        self.info = info
        self.vault = vault
    }
    func setLookup(_ value: Lookup) { lookup = value }
    func refuseOtherPreparation() { otherRefused = true }
    func send(_ request: URLRequest) async throws -> MemberHTTPReply {
        let url = try require(request.url)
        func reply(_ status: Int, _ body: Data) -> MemberHTTPReply {
            .init(url: url, status: status, contentType: "application/json", cacheControl: "no-store", data: body)
        }
        func input() throws -> [String: Any] {
            try require(JSONSerialization.jsonObject(with: require(request.httpBody)) as? [String: Any])
        }
        switch url.path {
        case "/auth/session": return reply(200, try JSONEncoder().encode(info))
        case "/member/account/leave":
            return reply(200, try JSONSerialization.data(withJSONObject: [
                "profile": "atarasy.member-leave-status.1", "household": info.household, "blockers": [],
            ]))
        case "/member/account/leave/prepare":
            let commitment = try require(input()["confirmationDigest"] as? String)
            receivedDigest = commitment
            let origin = environment.origin.absoluteString
            let rpID = try require(environment.origin.host)
            let profile = "atarasy.member-leave.2"
            let review = "[\"\(profile)\",\"\(preparation)\",\"\(info.household)\",\"\(origin)\",\"\(rpID)\",2000,\"\(commitment)\"]"
            let digest = Canonical.challenge(review)
            return reply(200, try JSONSerialization.data(withJSONObject: [
                "profile": profile, "id": preparation, "household": info.household, "origin": origin, "rpID": rpID, "expiresAt": 2000,
                "confirmationDigest": commitment, "digest": digest,
                "publicKey": ["challenge": digest, "rpId": rpID, "timeout": 1000, "userVerification": "required",
                              "allowCredentials": [["type": "public-key", "id": "YQ"]]],
            ]))
        case "/member/account/leave/submit":
            submitted += 1
            let saved = try require(vault.pendingLeaveConfirmations(environment: environment).first { $0.preparation == preparation })
            matchedSavedIntent = saved.preparation == preparation && Canonical.challenge(saved.capability) == receivedDigest
            throw MemberFailure.unavailable
        case "/member/account/leave/confirmation":
            lookups += 1
            allLookupsUnauthenticated = allLookupsUnauthenticated && request.value(forHTTPHeaderField: "Authorization") == nil
            let value = try input()
            if value["preparation"] as? String == "44444444-4444-4444-8444-444444444444" {
                return otherRefused
                    ? reply(200, Data(#"{"profile":"atarasy.member-leave-refused.1"}"#.utf8))
                    : reply(404, Data(#"{"error":"leave_confirmation_unavailable"}"#.utf8))
            }
            guard value["preparation"] as? String == preparation,
                  let capability = value["capability"] as? String, Canonical.challenge(capability) == receivedDigest else {
                throw MemberFailure.scopeMismatch
            }
            switch lookup {
            case .missing: return reply(404, Data(#"{"error":"leave_confirmation_unavailable"}"#.utf8))
            case .ambiguous: return reply(200, Data(#"{"profile":"other","profile":"atarasy.member-leave-refused.1"}"#.utf8))
            case .committed: return reply(200, Data(#"{"profile":"atarasy.member-leave-committed.1"}"#.utf8))
            }
        default: throw MemberFailure.unavailable
        }
    }
    private func require<T>(_ value: T?) throws -> T {
        guard let value else { throw MemberFailure.malformed }
        return value
    }
}

@MainActor final class LeaveTests: XCTestCase {
    private let household = "key:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
    private let token = "amr1_" + String(repeating: "A", count: 43)
    private func data(_ value: Any) throws -> Data { try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]) }
    private func b64(_ data: Data) -> String { PasskeyBytes.encode(data) }
    private func environment() throws -> MemberEnvironment { try MemberEnvironment(name: "test", origin: URL(string: "https://leave.example")!) }
    private func leaveCeremony(_ origin: String) -> [String: Any] {
        ["profile": "atarasy.member-leave.1", "id": "22222222-2222-4222-8222-222222222222", "household": household,
         "origin": origin, "rpID": URL(string: origin)!.host!, "expiresAt": 2000,
         "digest": b64(Data(repeating: 9, count: 32)),
         "publicKey": ["challenge": b64(Data(repeating: 9, count: 32)), "rpId": URL(string: origin)!.host!, "timeout": 1000, "userVerification": "required", "allowCredentials": [["type": "public-key", "id": "YQ"]]]]
    }
    private func client(_ transport: LeaveTransport, _ vault: LeaveVault, _ environment: MemberEnvironment, session: MemberSessionInfo) async throws -> MemberClient {
        try vault.save(.init(token: token, info: session), environment: environment)
        let client = MemberClient(environment: environment, transport: transport, vault: vault, now: { 1000 })
        _ = try await client.restore(household: household)
        return client
    }

    func testDeletionConfirmationSurvivesAReplacementClientAndDoesNotNeedABearer() async throws {
        let env = try environment()
        let info = MemberSessionInfo(id: "session", household: household, presenters: [], expiresAt: 5000)
        let vault = LeaveVault()
        try vault.save(.init(token: token, info: info), environment: env)
        let transport = ConfirmationTransport(environment: env, info: info, vault: vault)
        func newAccount(confirmationEnabled: Bool = true) -> MemberAccount {
            let client = MemberClient(environment: env, transport: transport, vault: vault, now: { 1000 })
            return MemberAccount(service: client, passkeys: LeavePasskeys(credential: "YQ"),
                                 cleanupJournal: (vault, env), confirmAfterRestart: confirmationEnabled)
        }
        let initial = newAccount()
        await initial.restore(household: household)
        await initial.refreshLeaveStatus()
        XCTAssertEqual(initial.leavePhase, .ready)
        vault.setConfirmationWritable(false)
        await initial.deleteAccount()
        let blockedSubmissions = await transport.submitted
        XCTAssertEqual(blockedSubmissions, 0)
        XCTAssertEqual(try vault.pendingLeaveConfirmations(environment: env).count, 0)
        vault.setConfirmationWritable(true)
        let otherHousehold = "unrelated-household"
        let otherPreparation = "44444444-4444-4444-8444-444444444444"
        let otherSession = MemberSessionInfo(id: "other-session", household: otherHousehold, presenters: [], expiresAt: 5000)
        try vault.save(.init(token: token, info: otherSession), environment: env)
        try vault.saveLeaveConfirmation(environment: env, record: .init(
            household: otherHousehold, credential: "Yg", preparation: otherPreparation,
            capability: PasskeyBytes.encode(Data(repeating: 9, count: 32))
        ))
        await initial.refreshLeaveStatus()
        await initial.deleteAccount()
        XCTAssertEqual(initial.leavePhase, .failed)
        let bound = await transport.matchedSavedIntent
        XCTAssertTrue(bound)

        let replacement = newAccount()
        await replacement.retryPendingCleanup()
        XCTAssertNotNil(try vault.load(environment: env, household: household))
        XCTAssertEqual(try vault.pendingLeaveConfirmations(environment: env).count, 2)
        await transport.setLookup(.ambiguous)
        await replacement.retryPendingCleanup()
        XCTAssertNotNil(try vault.load(environment: env, household: household))
        XCTAssertEqual(try vault.pendingLeaveConfirmations(environment: env).count, 2)
        await transport.refuseOtherPreparation()
        await replacement.retryPendingCleanup()
        XCTAssertNotNil(try vault.load(environment: env, household: otherHousehold))
        XCTAssertEqual(try vault.pendingLeaveConfirmations(environment: env).map(\.preparation), ["22222222-2222-4222-8222-222222222222"])
        await transport.setLookup(.committed)
        vault.setSessionRemovalWritable(false)
        await replacement.retryPendingCleanup()
        XCTAssertEqual(try vault.pendingCleanup(environment: env), household)
        XCTAssertEqual(try vault.pendingLeaveConfirmations(environment: env).count, 1)
        vault.setSessionRemovalWritable(true)
        let restartedAgain = newAccount(confirmationEnabled: false)
        await restartedAgain.retryPendingCleanup()
        XCTAssertNil(try vault.pendingCleanup(environment: env))
        XCTAssertNil(try vault.load(environment: env, household: household))
        XCTAssertNotNil(try vault.load(environment: env, household: otherHousehold))
        XCTAssertEqual(try vault.pendingLeaveConfirmations(environment: env).count, 0)
        let allLookupsUnauthenticated = await transport.allLookupsUnauthenticated
        let finalSubmissions = await transport.submitted
        let lookups = await transport.lookups
        XCTAssertTrue(allLookupsUnauthenticated)
        XCTAssertEqual(lookups, 9)
        XCTAssertEqual(finalSubmissions, 1)
    }

    // MARK: status

    func testStatusDecodesAnUnrecognisedBlockerKindWithoutDroppingIt() async throws {
        let env = try environment(), session = MemberSessionInfo(id: "session", household: household, presenters: [], expiresAt: 5000)
        let status: [String: Any] = ["profile": "atarasy.member-leave-status.1", "household": household, "blockers": [["kind": "a_kind_this_build_has_never_heard_of", "id": "row-1"], ["kind": "co_signer", "id": "key:other-household"]]]
        let transport = LeaveTransport([.init(status: 200, data: try JSONEncoder().encode(session)), .init(status: 200, data: try data(status))])
        let client = try await client(transport, LeaveVault(), env, session: session)
        let value = try await client.leaveStatus()
        XCTAssertEqual(value.blockers.count, 2)
        XCTAssertEqual(value.blockers[0].kind, "a_kind_this_build_has_never_heard_of")
        XCTAssertEqual(value.blockers[0].id, "row-1")
        XCTAssertEqual(value.blockers[1].kind, "co_signer")
    }
    func testStatusForAnotherHouseholdIsRefused() async throws {
        let env = try environment(), session = MemberSessionInfo(id: "session", household: household, presenters: [], expiresAt: 5000)
        let status: [String: Any] = ["profile": "atarasy.member-leave-status.1", "household": "key:" + String(repeating: "B", count: 42) + "A", "blockers": []]
        let transport = LeaveTransport([.init(status: 200, data: try JSONEncoder().encode(session)), .init(status: 200, data: try data(status))])
        let client = try await client(transport, LeaveVault(), env, session: session)
        do { _ = try await client.leaveStatus(); XCTFail("Expected household mismatch refusal") } catch {}
    }
    func testStatusWithAnExtraKeyIsRefused() async throws {
        let env = try environment(), session = MemberSessionInfo(id: "session", household: household, presenters: [], expiresAt: 5000)
        let status: [String: Any] = ["profile": "atarasy.member-leave-status.1", "household": household, "blockers": [], "extra": true]
        let transport = LeaveTransport([.init(status: 200, data: try JSONEncoder().encode(session)), .init(status: 200, data: try data(status))])
        let client = try await client(transport, LeaveVault(), env, session: session)
        do { _ = try await client.leaveStatus(); XCTFail("Expected exact-key refusal") } catch {}
    }

    // MARK: prepare

    func testPrepareTwoHundredReturnsAReviewableCeremony() async throws {
        let env = try environment(), session = MemberSessionInfo(id: "session", household: household, presenters: [], expiresAt: 5000)
        let ceremony = leaveCeremony(env.origin.absoluteString)
        let transport = LeaveTransport([.init(status: 200, data: try JSONEncoder().encode(session)), .init(status: 200, data: try data(ceremony))])
        let client = try await client(transport, LeaveVault(), env, session: session)
        let prepared = try await client.prepareLeave()
        XCTAssertEqual(prepared.id, "22222222-2222-4222-8222-222222222222")
        XCTAssertEqual(prepared.household, household)
        XCTAssertEqual(prepared.origin, env.origin.absoluteString)
        XCTAssertEqual(prepared.rpID, env.origin.host)
        XCTAssertEqual(prepared.ceremony.publicKey["challenge"], .string(prepared.digest))
        let paths = await transport.paths()
        XCTAssertEqual(paths, ["/auth/session", "/member/account/leave/prepare"])
    }
    func testPrepareFourOhNineCarriesTheBlockerListAsATypedError() async throws {
        let env = try environment(), session = MemberSessionInfo(id: "session", household: household, presenters: [], expiresAt: 5000)
        let blocked: [String: Any] = ["error": "leave_blocked", "blockers": [["kind": "offer_in_progress", "id": "offer-1"]]]
        let transport = LeaveTransport([.init(status: 200, data: try JSONEncoder().encode(session)), .init(status: 409, data: try data(blocked))])
        let client = try await client(transport, LeaveVault(), env, session: session)
        do {
            _ = try await client.prepareLeave(); XCTFail("Expected leave_blocked")
        } catch MemberLeaveError.blocked(let blockers) {
            XCTAssertEqual(blockers, [.init(kind: "offer_in_progress", id: "offer-1")])
        }
    }
    func testPrepareRefusesAChallengeThatDoesNotMatchTheDigest() async throws {
        let env = try environment(), session = MemberSessionInfo(id: "session", household: household, presenters: [], expiresAt: 5000)
        var ceremony = leaveCeremony(env.origin.absoluteString)
        var publicKey = ceremony["publicKey"] as! [String: Any]; publicKey["challenge"] = b64(Data(repeating: 1, count: 32)); ceremony["publicKey"] = publicKey
        let transport = LeaveTransport([.init(status: 200, data: try JSONEncoder().encode(session)), .init(status: 200, data: try data(ceremony))])
        let client = try await client(transport, LeaveVault(), env, session: session)
        do { _ = try await client.prepareLeave(); XCTFail("Expected digest/challenge mismatch refusal") } catch {}
    }
    func testPrepareRefusesAForeignOrigin() async throws {
        let env = try environment(), session = MemberSessionInfo(id: "session", household: household, presenters: [], expiresAt: 5000)
        var ceremony = leaveCeremony(env.origin.absoluteString); ceremony["origin"] = "https://elsewhere.example"
        let transport = LeaveTransport([.init(status: 200, data: try JSONEncoder().encode(session)), .init(status: 200, data: try data(ceremony))])
        let client = try await client(transport, LeaveVault(), env, session: session)
        do { _ = try await client.prepareLeave(); XCTFail("Expected origin refusal") } catch {}
    }

    // MARK: submit

    func testSubmitDecodesTheReceiptAndRemovesTheLocalSession() async throws {
        let env = try environment(), session = MemberSessionInfo(id: "session", household: household, presenters: ["merchant"], expiresAt: 5000)
        let ceremony = leaveCeremony(env.origin.absoluteString)
        let left: [String: Any] = ["profile": "atarasy.member-left.1", "household": household, "leftAt": 1500, "deleted": ["offers": 2, "privateRecords": 3]]
        let vault = LeaveVault()
        let transport = LeaveTransport([.init(status: 200, data: try JSONEncoder().encode(session)), .init(status: 200, data: try data(ceremony)), .init(status: 200, data: try data(left))])
        let client = try await client(transport, vault, env, session: session)
        let prepared = try await client.prepareLeave()
        let assertion = MemberPasskeyResponse.assertion(id: "YQ", clientDataJSON: "Yg", authenticatorData: "Yw", signature: "ZA", userHandle: "ZQ")
        let result = try await client.leave(prepared, assertion: assertion)
        XCTAssertEqual(result.household, household); XCTAssertEqual(result.leftAt, 1500)
        // The saved session is gone: restoring it again finds nothing.
        XCTAssertNil(try vault.load(environment: env, household: household))
        // The in-memory active session is gone too: any further authenticated call is refused.
        do { _ = try await client.offers(presenter: "merchant"); XCTFail("Expected the session to be gone") }
        catch MemberFailure.expired {} catch MemberFailure.scopeMismatch {}
    }
    func testConfirmedDeletionIsRecordedEvenIfTheScreenLocksAndItsTaskIsCancelled() async throws {
        let env = try environment()
        let session = MemberSessionInfo(id: "session", household: household, presenters: [], expiresAt: 5000)
        let left: [String: Any] = ["profile": "atarasy.member-left.1", "household": household, "leftAt": 1500, "deleted": ["privateRecords": 3]]
        let vault = LeaveVault()
        let transport = LeaveTransport([
            .init(status: 200, data: try JSONEncoder().encode(session)),
            .init(status: 200, data: try data(leaveCeremony(env.origin.absoluteString))),
            .init(status: 200, data: try data(left)),
        ], holdSubmission: true)
        let client = try await client(transport, vault, env, session: session)
        let prepared = try await client.prepareLeave()
        let assertion = MemberPasskeyResponse.assertion(id: "YQ", clientDataJSON: "Yg", authenticatorData: "Yw", signature: "ZA", userHandle: "ZQ")
        let submission = Task { try await client.leave(prepared, assertion: assertion) }
        await transport.waitForSubmission()
        await client.lockLocalAccess()
        submission.cancel()
        await transport.releaseSubmission()

        let receipt = try await submission.value
        XCTAssertEqual(receipt.household, household)
        XCTAssertEqual(try vault.pendingCleanup(environment: env), household)
        XCTAssertNil(try vault.load(environment: env, household: household))
    }
    func testSubmitFourOhNineIsATypedRefusalAndKeepsTheLocalSession() async throws {
        let env = try environment(), session = MemberSessionInfo(id: "session", household: household, presenters: ["merchant"], expiresAt: 5000)
        let ceremony = leaveCeremony(env.origin.absoluteString)
        let refused: [String: Any] = ["error": "leave_blocked", "blockers": [["kind": "operation_pending", "id": "op-1"]]]
        let vault = LeaveVault()
        let transport = LeaveTransport([.init(status: 200, data: try JSONEncoder().encode(session)), .init(status: 200, data: try data(ceremony)), .init(status: 409, data: try data(refused))])
        let client = try await client(transport, vault, env, session: session)
        let prepared = try await client.prepareLeave()
        let assertion = MemberPasskeyResponse.assertion(id: "YQ", clientDataJSON: "Yg", authenticatorData: "Yw", signature: "ZA", userHandle: "ZQ")
        do { _ = try await client.leave(prepared, assertion: assertion); XCTFail("Expected a refusal") }
        catch MemberLeaveError.blocked(let blockers) { XCTAssertEqual(blockers, [.init(kind: "operation_pending", id: "op-1")]) }
        XCTAssertNotNil(try vault.load(environment: env, household: household))
    }
    func testSubmitForAnotherHouseholdIsRefused() async throws {
        let env = try environment(), session = MemberSessionInfo(id: "session", household: household, presenters: [], expiresAt: 5000)
        let ceremony = leaveCeremony(env.origin.absoluteString)
        let left: [String: Any] = ["profile": "atarasy.member-left.1", "household": "key:" + String(repeating: "C", count: 42) + "A", "leftAt": 1500, "deleted": [:]]
        let transport = LeaveTransport([.init(status: 200, data: try JSONEncoder().encode(session)), .init(status: 200, data: try data(ceremony)), .init(status: 200, data: try data(left))])
        let client = try await client(transport, LeaveVault(), env, session: session)
        let prepared = try await client.prepareLeave()
        let assertion = MemberPasskeyResponse.assertion(id: "YQ", clientDataJSON: "Yg", authenticatorData: "Yw", signature: "ZA", userHandle: "ZQ")
        do { _ = try await client.leave(prepared, assertion: assertion); XCTFail("Expected household mismatch refusal") } catch {}
    }

    // MARK: export

    func testExportKeepsNodeAndPrivateRecordsByteExact() async throws {
        let env = try environment(), session = MemberSessionInfo(id: "session", household: household, presenters: [], expiresAt: 5000)
        // Hand-built, not run through JSONSerialization, so re-encoding could not
        // accidentally produce the same bytes: nested braces, a colon and a comma inside a
        // string value, and out-of-order keys relative to "node"/"privateRecords".
        let body = Data("""
        {"household":"\(household)","profile":"atarasy.member-export.1","exportedAt":1234,"node":{"a":1,"nested":{"b":"x:y, z"}},"privateRecords":[{"id":"r1","note":"a{b}c"},{"id":"r2"}]}
        """.utf8)
        let transport = LeaveTransport([.init(status: 200, data: try JSONEncoder().encode(session)), .init(status: 200, data: body)])
        let client = try await client(transport, LeaveVault(), env, session: session)
        let export = try await client.exportAccount()
        XCTAssertEqual(export.household, household); XCTAssertEqual(export.exportedAt, 1234)
        XCTAssertEqual(String(decoding: export.node, as: UTF8.self), #"{"a":1,"nested":{"b":"x:y, z"}}"#)
        XCTAssertEqual(String(decoding: export.privateRecords, as: UTF8.self), #"[{"id":"r1","note":"a{b}c"},{"id":"r2"}]"#)
        // The reassembled file embeds those same bytes verbatim and parses back to an
        // equivalent document.
        let reassembled = try export.fileContents()
        let parsedOriginal = try JSONSerialization.jsonObject(with: body) as! [String: Any]
        let parsedReassembled = try JSONSerialization.jsonObject(with: reassembled) as! [String: Any]
        XCTAssertEqual(parsedOriginal["household"] as? String, parsedReassembled["household"] as? String)
        XCTAssertEqual((parsedOriginal["exportedAt"] as? NSNumber)?.int64Value, (parsedReassembled["exportedAt"] as? NSNumber)?.int64Value)
        XCTAssertTrue(String(decoding: reassembled, as: UTF8.self).contains(#""node":{"a":1,"nested":{"b":"x:y, z"}}"#))
    }
    func testExportWithAMissingFieldIsRefused() async throws {
        let env = try environment(), session = MemberSessionInfo(id: "session", household: household, presenters: [], expiresAt: 5000)
        let body: [String: Any] = ["profile": "atarasy.member-export.1", "household": household, "exportedAt": 1, "node": [:]]
        let transport = LeaveTransport([.init(status: 200, data: try JSONEncoder().encode(session)), .init(status: 200, data: try data(body))])
        let client = try await client(transport, LeaveVault(), env, session: session)
        do { _ = try await client.exportAccount(); XCTFail("Expected missing-field refusal") } catch {}
    }
    func testExportForAnotherHouseholdIsRefused() async throws {
        let env = try environment(), session = MemberSessionInfo(id: "session", household: household, presenters: [], expiresAt: 5000)
        let body: [String: Any] = ["profile": "atarasy.member-export.1", "household": "key:" + String(repeating: "D", count: 42) + "A", "exportedAt": 1, "node": [:], "privateRecords": []]
        let transport = LeaveTransport([.init(status: 200, data: try JSONEncoder().encode(session)), .init(status: 200, data: try data(body))])
        let client = try await client(transport, LeaveVault(), env, session: session)
        do { _ = try await client.exportAccount(); XCTFail("Expected household mismatch refusal") } catch {}
    }
}

// MARK: - MemberAccount-level

@MainActor private final class LeaveAccountService: MemberAccountService {
    let info = MemberSessionInfo(id: "session", household: "server-household", presenters: ["merchant"], expiresAt: 5_000_000)
    var status = MemberLeaveStatus(profile: "atarasy.member-leave-status.1", household: "server-household", blockers: [])
    var prepared: PreparedMemberLeave?
    var leftResult: MemberLeft?
    var refusedAtSubmit: [MemberLeaveBlocker]?
    var calls: [String] = []
    var disableRefreshCalled = false
    var localStorageAvailable = true
    var forgottenHouseholds: [String] = []
    var localEraseAttempts = 0
    func forgetSavedSession(household: String) async throws {
        localEraseAttempts += 1
        guard localStorageAvailable else { throw MemberFailure.storage }
        forgottenHouseholds.append(household)
    }
    func registrationOptions(invitation: String) async throws -> MemberCeremony { throw MemberFailure.unavailable }
    func loginOptions() async throws -> MemberCeremony { throw MemberFailure.unavailable }
    func register(ceremony: MemberCeremony, response: MemberPasskeyResponse) async throws { throw MemberFailure.unavailable }
    func login(ceremony: MemberCeremony, response: MemberPasskeyResponse) async throws -> MemberSessionInfo { info }
    func restore(household: String) async throws -> MemberSessionInfo? { info }
    func offers(presenter: String) async throws -> [MemberOfferSummary] { [] }
    func logout() async throws -> MemberLogoutOutcome { .revoked }
    func disableRefresh() async throws -> MemberRefreshSubscription { disableRefreshCalled = true; throw MemberFailure.unavailable }
    func leaveStatus() async throws -> MemberLeaveStatus { calls.append("status"); return status }
    func prepareLeave() async throws -> PreparedMemberLeave {
        calls.append("prepare")
        guard let prepared else { throw MemberLeaveError.blocked(status.blockers) }
        return prepared
    }
    func leave(_ prepared: PreparedMemberLeave, assertion: MemberPasskeyResponse) async throws -> MemberLeft {
        calls.append("leave")
        if let refusedAtSubmit { throw MemberLeaveError.blocked(refusedAtSubmit) }
        guard let leftResult else { throw MemberFailure.unavailable }
        return leftResult
    }
}
@MainActor private final class LeavePasskeys: MemberPasskeyAuthorising {
    var kinds: [NativePasskeyOptions.Kind] = []
    let credential: String
    init(credential: String = "fixture") { self.credential = credential }
    func authorise(_ ceremony: MemberCeremony, kind: NativePasskeyOptions.Kind) async throws -> MemberPasskeyResponse {
        kinds.append(kind)
        return .assertion(id: credential, clientDataJSON: "fixture", authenticatorData: "fixture", signature: "fixture", userHandle: "fixture")
    }
}

private final class LeaveCleanupJournal: MemberCleanupJournal, @unchecked Sendable {
    private let lock = NSLock()
    private var scopes: [String: String] = [:]
    private var available = true

    func setAvailable(_ value: Bool) {
        lock.withLock { available = value }
    }

    func pendingCleanup(environment: MemberEnvironment) throws -> String? {
        try lock.withLock {
            guard available else { throw MemberFailure.storage }
            return scopes[environment.origin.absoluteString]
        }
    }

    func recordCleanup(environment: MemberEnvironment, household: String) throws {
        try lock.withLock {
            guard available else { throw MemberFailure.storage }
            let origin = environment.origin.absoluteString
            guard scopes[origin] == nil || scopes[origin] == household else { throw MemberFailure.storage }
            scopes[origin] = household
        }
    }

    func completeCleanup(environment: MemberEnvironment, household: String) throws {
        try lock.withLock {
            guard available else { throw MemberFailure.storage }
            let origin = environment.origin.absoluteString
            guard scopes[origin] == nil || scopes[origin] == household else { throw MemberFailure.storage }
            scopes[origin] = nil
        }
    }
}

@MainActor final class LeaveAccountTests: XCTestCase {
    func testStatusWithBlockersDoesNotOfferDeletion() async {
        let service = LeaveAccountService()
        service.status = .init(profile: "atarasy.member-leave-status.1", household: "server-household", blockers: [.init(kind: "co_signer", id: "key:other")])
        let account = MemberAccount(service: service, passkeys: LeavePasskeys())
        await account.restore(household: "server-household")
        await account.refreshLeaveStatus()
        XCTAssertEqual(account.leavePhase, .blocked)
        XCTAssertEqual(account.leaveBlockers, [.init(kind: "co_signer", id: "key:other")])
        // Deletion does nothing while blocked: it only runs from `.ready`.
        await account.deleteAccount()
        XCTAssertEqual(service.calls, ["status"])
        XCTAssertNotNil(account.session)
    }
    func testSuccessfulDeletionClearsTheSessionWithoutAClientRefreshTeardown() async {
        let service = LeaveAccountService()
        service.prepared = .init(ceremony: .init(id: "leave-1", expiresAt: 9_000_000, publicKey: [:]), id: "leave-1", household: "server-household", origin: "https://unit.example", rpID: "unit.example", digest: "digest", sessionID: "session")
        service.leftResult = .init(profile: "atarasy.member-left.1", household: "server-household", leftAt: 4000, deleted: .object(["offers": .integer(1)]))
        let passkeys = LeavePasskeys()
        let account = MemberAccount(service: service, passkeys: passkeys)
        await account.restore(household: "server-household")
        await account.refreshLeaveStatus()
        XCTAssertEqual(account.leavePhase, .ready)
        await account.deleteAccount()
        // The server deletes the refresh subscription with the account.
        XCTAssertFalse(service.disableRefreshCalled)
        XCTAssertEqual(service.calls, ["status", "prepare", "leave"])
        XCTAssertEqual(passkeys.kinds, [.leave])
        XCTAssertNil(account.session)
        XCTAssertEqual(account.leavePhase, .done)
        XCTAssertEqual(account.leaveResult?.leftAt, 4000)
        XCTAssertTrue(account.leaveNotice.contains("deleted"))
    }
    func testConfirmedCleanupRestoresAMissedJournalWriteAndResumesOfflineAfterRestart() async throws {
        let env = try MemberEnvironment(name: "test", origin: URL(string: "https://unit.example")!)
        let journal = LeaveCleanupJournal()
        let initial = LeaveAccountService()
        initial.localStorageAvailable = false
        initial.prepared = .init(ceremony: .init(id: "leave-1", expiresAt: 9_000_000, publicKey: [:]), id: "leave-1", household: initial.info.household, origin: env.origin.absoluteString, rpID: "unit.example", digest: "digest", sessionID: "session")
        initial.leftResult = .init(profile: "atarasy.member-left.1", household: initial.info.household, leftAt: 4_000, deleted: .object([:]))
        let account = MemberAccount(service: initial, passkeys: LeavePasskeys(), cleanupJournal: (journal, env))

        await account.restore(household: initial.info.household)
        await account.refreshLeaveStatus()
        journal.setAvailable(false)
        await account.deleteAccount()
        XCTAssertEqual(account.leavePhase, .done)
        await account.retryPendingCleanup()
        XCTAssertEqual(initial.localEraseAttempts, 2)
        journal.setAvailable(true)
        XCTAssertNil(try journal.pendingCleanup(environment: env))
        await account.retryPendingCleanup()
        XCTAssertEqual(initial.localEraseAttempts, 3)
        XCTAssertEqual(try journal.pendingCleanup(environment: env), initial.info.household)

        let replacement = LeaveAccountService()
        let restarted = MemberAccount(service: replacement, passkeys: LeavePasskeys(), cleanupJournal: (journal, env))
        await restarted.retryPendingCleanup()
        XCTAssertEqual(replacement.forgottenHouseholds, [initial.info.household])
        XCTAssertTrue(replacement.calls.isEmpty)
        XCTAssertNil(try journal.pendingCleanup(environment: env))
    }
    func testARefusalAtSubmitShowsItsBlockersKeepsTheSessionAndLeavesRefreshOn() async {
        let service = LeaveAccountService()
        service.prepared = .init(ceremony: .init(id: "leave-1", expiresAt: 9_000_000, publicKey: [:]), id: "leave-1", household: "server-household", origin: "https://unit.example", rpID: "unit.example", digest: "digest", sessionID: "session")
        service.refusedAtSubmit = [.init(kind: "operation_pending", id: "op-1")]
        let account = MemberAccount(service: service, passkeys: LeavePasskeys())
        await account.restore(household: "server-household")
        await account.refreshLeaveStatus()
        await account.deleteAccount()
        XCTAssertEqual(account.leavePhase, .blocked)
        XCTAssertEqual(account.leaveBlockers, [.init(kind: "operation_pending", id: "op-1")])
        XCTAssertNotNil(account.session)
        XCTAssertFalse(service.disableRefreshCalled)
        XCTAssertFalse(account.leaveNotice.contains("Do not repeat"))
    }
    func testABlockerDiscoveredDuringPrepareReturnsToBlockedInsteadOfFailing() async {
        let service = LeaveAccountService()
        // `prepared` stays nil, so `prepareLeave()` throws `.blocked`.
        let account = MemberAccount(service: service, passkeys: LeavePasskeys())
        await account.restore(household: "server-household")
        await account.refreshLeaveStatus()
        XCTAssertEqual(account.leavePhase, .ready)
        await account.deleteAccount()
        XCTAssertEqual(account.leavePhase, .blocked)
        XCTAssertNotNil(account.session)
    }
}
