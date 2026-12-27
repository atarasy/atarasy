import Foundation
import CryptoKit
import Combine

public struct MemberHostExport: Sendable {
    public let id: String; public let household: String; public let sourceOrigin: URL; public let targetOrigin: URL
    public let digest: String; public let archive: String; public let sourceProof: String; public let privateRecords: [MemberPrivateNodeRecord]
}
public struct MemberHostImportReceipt: Codable, Equatable, Sendable {
    public let profile: String; public let move: String; public let household: String; public let sourceOrigin: String; public let targetOrigin: String
    public let archiveDigest: String; public let nodeDigest: String; public let privateRecords: Int; public let importedAt: Int64
}
public struct MemberHostImportAttestation: Sendable {
    public let receipt: MemberHostImportReceipt; let wire: MemberJSON
}
public enum MemberHostTerminalOutcome: String, Codable, Sendable { case retired, cancelled }
public struct MemberHostTerminalProof: Sendable {
    public let outcome: MemberHostTerminalOutcome
    let receipt: MemberHostImportReceipt
    let proof: String
}
public struct PreparedMemberHostImportAttestation: Sendable { public let receipt: MemberHostImportReceipt; public let ceremony: MemberCeremony; let digest: String }
public struct PreparedMemberHostRetirement: Sendable {
    public let ceremony: MemberCeremony; public let targetOrigin: URL; let move: String; let attestation: MemberJSON
    let archiveDigest: String; let receiptDigest: String
}
public struct MemberHostRetirement: Codable, Equatable, Sendable { public let profile: String; public let move: String; public let household: String; public let targetOrigin: String; public let archiveDigest: String; public let receiptDigest: String; public let retiredAt: Int64 }

public protocol MemberHostMoveService: Sendable {
    func loginOptions() async throws -> MemberCeremony
    func login(ceremony: MemberCeremony, response: MemberPasskeyResponse) async throws -> MemberSessionInfo
    func offers(presenter: String) async throws -> [MemberOfferSummary]
    func offerDetail(id: String) async throws -> MemberOfferDetail
    func settlement(offerID: String) async throws -> ProtocolSettlement
    func permissionList() async throws -> MemberPermissionList
    func exportHostMove(to target: MemberEnvironment) async throws -> MemberHostExport
    func importHostMove(_ export: MemberHostExport, privateRecords: [MemberPrivateNodeRecord]) async throws -> MemberHostImportReceipt
    func hostImportStatus(digest: String) async throws -> MemberHostImportReceipt
    func prepareHostImportAttestation(digest: String) async throws -> PreparedMemberHostImportAttestation
    func attestHostImport(_ prepared: PreparedMemberHostImportAttestation, assertion: MemberPasskeyResponse) async throws -> MemberHostImportAttestation
    func prepareHostRetirement(move: String, attestation: MemberHostImportAttestation) async throws -> PreparedMemberHostRetirement
    func retireHost(_ prepared: PreparedMemberHostRetirement, assertion: MemberPasskeyResponse) async throws -> MemberHostRetirement
}
extension MemberClient: MemberHostMoveService {}

public struct PendingMemberHostMove: Codable, Sendable {
    let receipt: MemberHostImportReceipt
    let credential: String
    var attestation: MemberJSON?
}

public protocol MemberHostMoveJournal: Sendable {
    func pendingHostMove(environment: MemberEnvironment) throws -> PendingMemberHostMove?
    func saveHostMove(environment: MemberEnvironment, record: PendingMemberHostMove) throws
    func forgetHostMove(environment: MemberEnvironment, move: String) throws
}

private protocol MemberFencedHostMoveService: MemberHostMoveService {
    func verifyHostMoveProtocol(peer: MemberEnvironment, household: String) async throws
    func recoverHostImportAttestation(_ expected: MemberHostImportReceipt, credential: String) async throws -> MemberHostImportAttestation
    func hostTerminalProof(_ attestation: MemberHostImportAttestation) async throws -> MemberHostTerminalProof
    func releaseHostImport(_ terminal: MemberHostTerminalProof) async throws
    func cancelHostMove(_ receipt: MemberHostImportReceipt) async throws
    func discardSavedSession(household: String) async throws
    func lockLocalAccess() async
    func endHostMoveSession(_ expected: MemberSessionInfo) async
}
extension MemberClient: MemberFencedHostMoveService {}

private enum HostMoveWire {
    static let fencedProtocol = "atarasy.member-host-move.2"
    static let digestPattern = "^[A-Za-z0-9_-]{43}\\z"
    static func isHostProof(_ value: String) -> Bool {
        value.utf8.count == 86 && (try? PasskeyBytes.decode(value, maximum: 64).count) == 64
    }

    static func emptyRecovery(_ value: Any?) -> Bool {
        let lists: Set<String> = ["keys", "configurations", "requests", "logs"]
        guard let row = value as? [String: Any], Set(row.keys) == lists.union(["profile"]),
              row["profile"] as? String == "atarasy.member-recovery-move.1" else { return false }
        return lists.allSatisfy { (row[$0] as? [Any])?.isEmpty == true }
    }

    static func archiveBytes(_ value: String) throws -> Data {
        guard !value.isEmpty, value.utf8.count <= 8_000_000, value.count % 4 != 1, value.range(of: "^[A-Za-z0-9_-]+\\z", options: .regularExpression) != nil else { throw MemberFailure.malformed }
        let padded = value.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/") + String(repeating: "=", count: (4 - value.count % 4) % 4)
        guard let bytes = Data(base64Encoded: padded), bytes.count <= 6_000_000, PasskeyBytes.encode(bytes) == value else { throw MemberFailure.malformed }; return bytes
    }
    static func object(_ data: Data, keys: Set<String>) throws -> [String: Any] {
        guard let value = try? JSONSerialization.jsonObject(with: data) as? [String: Any], Set(value.keys) == keys else { throw MemberFailure.malformed }; return value
    }
    static func whole(_ value: Any?) -> Int64? {
        guard let number = value as? NSNumber, String(cString: number.objCType) != "c" else { return nil }
        let result = number.int64Value
        return result >= 0 && number.doubleValue == Double(result) ? result : nil
    }
    static func url(_ value: String) throws -> URL { guard let raw = URL(string: value), let result = try? MemberEnvironment(name: "move", origin: raw).origin, result.absoluteString == value else { throw MemberFailure.malformed }; return result }
    static func receipt(_ json: MemberJSON, household: String, source: URL? = nil, target: URL? = nil) throws -> MemberHostImportReceipt {
        guard case .object(let object) = json, Set(object.keys) == ["profile", "move", "household", "sourceOrigin", "targetOrigin", "archiveDigest", "nodeDigest", "privateRecords", "importedAt"] else { throw MemberFailure.malformed }
        let value = try JSONDecoder().decode(MemberHostImportReceipt.self, from: JSONEncoder().encode(json))
        let sourceURL = try url(value.sourceOrigin), targetURL = try url(value.targetOrigin)
        guard value.profile == "atarasy.member-host-import-receipt.1", UUID(uuidString: value.move)?.uuidString.lowercased() == value.move, value.household == household,
              value.archiveDigest.range(of: digestPattern, options: .regularExpression) != nil, value.nodeDigest.range(of: "^[a-f0-9]{64}\\z", options: .regularExpression) != nil,
              value.privateRecords >= 0 && value.privateRecords <= 10_000, value.importedAt >= 0,
              source.map({ $0 == sourceURL }) ?? true, target.map({ $0 == targetURL }) ?? true else { throw MemberFailure.scopeMismatch }
        return value
    }
    static func ceremony(_ object: [String: Any], environment: MemberEnvironment, now: Int64) throws -> MemberCeremony {
        guard let data = try? JSONSerialization.data(withJSONObject: ["id": object["id"] as Any, "expiresAt": object["expiresAt"] as Any, "publicKey": object["publicKey"] as Any]),
              let value = try? JSONDecoder().decode(MemberCeremony.self, from: data) else { throw MemberFailure.malformed }
        _ = try NativePasskeyOptions(ceremony: value, environment: environment, kind: .hostMove, now: now); return value
    }
    static func assertionID(_ value: MemberPasskeyResponse) throws -> String { guard value.id == value.rawId, !value.id.isEmpty else { throw MemberFailure.scopeMismatch }; return value.id }
}

public extension MemberClient {
    func verifyHostMoveProtocol(peer: MemberEnvironment, household: String) async throws {
        guard fencedHostMove, environment.origin != peer.origin else { throw MemberFailure.invalidInput }
        let peerOrigin = peer.origin.absoluteString
        let body = try JSONEncoder().encode(["protocol": HostMoveWire.fencedProtocol, "peerOrigin": peerOrigin])
        let (reply, _) = try await read("/member/host-move/protocol", body: body, expectedHousehold: household)
        let accepted = try decode([String: String].self, reply, keys: ["protocol", "peerOrigin"])
        guard accepted["protocol"] == HostMoveWire.fencedProtocol, accepted["peerOrigin"] == peerOrigin else { throw MemberFailure.scopeMismatch }
    }

    func exportHostMove(to target: MemberEnvironment) async throws -> MemberHostExport {
        guard target.origin != environment.origin else { throw MemberFailure.invalidInput }
        var input = ["targetOrigin": target.origin.absoluteString]
        if fencedHostMove { input["protocol"] = HostMoveWire.fencedProtocol }
        let (reply, info) = try await read("/member/host-move/export", body: JSONEncoder().encode(input))
        guard reply.status == 201 else { throw MemberFailure.http(reply.status) }
        let object = try HostMoveWire.object(reply.data, keys: ["profile", "id", "household", "sourceOrigin", "targetOrigin", "digest", "archive", "createdAt", "sourceProof"])
        guard object["profile"] as? String == "atarasy.member-host-export.1", object["household"] as? String == info.household,
              object["sourceOrigin"] as? String == environment.origin.absoluteString, object["targetOrigin"] as? String == target.origin.absoluteString, HostMoveWire.whole(object["createdAt"]) != nil,
              let id = object["id"] as? String, UUID(uuidString: id)?.uuidString.lowercased() == id, let encoded = object["archive"] as? String,
              let sourceProof = object["sourceProof"] as? String, HostMoveWire.isHostProof(sourceProof),
              let suppliedDigest = object["digest"] as? String, suppliedDigest.range(of: HostMoveWire.digestPattern, options: .regularExpression) != nil,
              let bytes = try? HostMoveWire.archiveBytes(encoded), PasskeyBytes.encode(Data(SHA256.hash(data: bytes))) == suppliedDigest else { throw MemberFailure.malformed }
        guard let archive = try? JSONSerialization.jsonObject(with: bytes) as? [String: Any], Set(archive.keys) == ["profile", "move", "household", "sourceOrigin", "targetOrigin", "exportedAt", "node", "privateRecords", "recovery"],
              archive["profile"] as? String == "atarasy.member-host-archive.1", archive["move"] as? String == id, archive["household"] as? String == info.household,
              let sourceText = archive["sourceOrigin"] as? String, let targetText = archive["targetOrigin"] as? String, try HostMoveWire.url(sourceText) == environment.origin, try HostMoveWire.url(targetText) == target.origin,
              HostMoveWire.whole(archive["exportedAt"]) != nil, HostMoveWire.emptyRecovery(archive["recovery"]),
              let rows = archive["privateRecords"] as? [Any], rows.count <= 10_000, rows.allSatisfy(validatePrivateRecordObject), let rowData = try? JSONSerialization.data(withJSONObject: rows), let records = try? JSONDecoder().decode([MemberPrivateNodeRecord].self, from: rowData), Set(records.map(\.id)).count == records.count else { throw MemberFailure.malformed }
        return .init(id: id, household: info.household, sourceOrigin: environment.origin, targetOrigin: target.origin, digest: suppliedDigest, archive: encoded, sourceProof: sourceProof, privateRecords: records)
    }
    func importHostMove(_ export: MemberHostExport, privateRecords: [MemberPrivateNodeRecord]) async throws -> MemberHostImportReceipt {
        guard export.targetOrigin == environment.origin else { throw MemberFailure.scopeMismatch }
        struct Input: Encodable {
            let archive: String
            let digest: String
            let sourceProof: String
            let privateRecords: [MemberPrivateNodeRecord]
            let protocolVersion: String?
            enum CodingKeys: String, CodingKey {
                case archive, digest, sourceProof, privateRecords
                case protocolVersion = "protocol"
            }
        }
        let input = Input(archive: export.archive, digest: export.digest, sourceProof: export.sourceProof, privateRecords: privateRecords,
                          protocolVersion: fencedHostMove ? HostMoveWire.fencedProtocol : nil)
        let (reply, info) = try await read("/member/host-move/import", body: JSONEncoder().encode(input), expectedHousehold: export.household)
        guard reply.status == 201 else { throw MemberFailure.http(reply.status) }
        let json = try JSONDecoder().decode(MemberJSON.self, from: reply.data), value = try HostMoveWire.receipt(json, household: info.household, source: export.sourceOrigin, target: environment.origin)
        guard value.move == export.id, value.archiveDigest == export.digest, value.privateRecords == privateRecords.count else { throw MemberFailure.scopeMismatch }; return value
    }
    func hostImportStatus(digest: String) async throws -> MemberHostImportReceipt {
        guard digest.range(of: HostMoveWire.digestPattern, options: .regularExpression) != nil else { throw MemberFailure.invalidInput }
        let (reply, info) = try await read("/member/host-move/imports/" + digest), json = try JSONDecoder().decode(MemberJSON.self, from: reply.data)
        let value = try HostMoveWire.receipt(json, household: info.household, target: environment.origin); guard value.archiveDigest == digest else { throw MemberFailure.scopeMismatch }; return value
    }
    func prepareHostImportAttestation(digest: String) async throws -> PreparedMemberHostImportAttestation {
        guard digest.range(of: HostMoveWire.digestPattern, options: .regularExpression) != nil else { throw MemberFailure.invalidInput }
        let (reply, info) = try await read("/member/host-move/imports/" + digest + "/prepare", body: Data("{}".utf8)), object = try HostMoveWire.object(reply.data, keys: ["profile", "receipt", "id", "expiresAt", "publicKey"])
        guard object["profile"] as? String == "atarasy.member-host-import-attestation-review.1", let receiptObject = object["receipt"], let receiptData = try? JSONSerialization.data(withJSONObject: receiptObject), let receiptJSON = try? JSONDecoder().decode(MemberJSON.self, from: receiptData) else { throw MemberFailure.malformed }
        let receipt = try HostMoveWire.receipt(receiptJSON, household: info.household, target: environment.origin); guard receipt.archiveDigest == digest else { throw MemberFailure.scopeMismatch }
        return .init(receipt: receipt, ceremony: try HostMoveWire.ceremony(object, environment: environment, now: now()), digest: digest)
    }
    func attestHostImport(_ prepared: PreparedMemberHostImportAttestation, assertion: MemberPasskeyResponse) async throws -> MemberHostImportAttestation {
        _ = try HostMoveWire.assertionID(assertion)
        struct Input: Encodable {
            let preparation: String
            let assertion: MemberPasskeyResponse
            let protocolVersion: String?
            enum CodingKeys: String, CodingKey {
                case preparation, assertion
                case protocolVersion = "protocol"
            }
        }
        let input = Input(preparation: prepared.ceremony.id, assertion: assertion, protocolVersion: fencedHostMove ? HostMoveWire.fencedProtocol : nil)
        let (reply, info) = try await read("/member/host-move/imports/" + prepared.digest + "/attest", body: JSONEncoder().encode(input))
        let json = try JSONDecoder().decode(MemberJSON.self, from: reply.data)
        let expectedAssertion = try JSONDecoder().decode(MemberJSON.self, from: JSONEncoder().encode(assertion))
        guard case .object(let object) = json, Set(object.keys) == ["profile", "receipt", "proof", "targetProof"], object["profile"] == .string("atarasy.member-host-import-attestation.1"),
              case .string(let targetProof) = object["targetProof"], HostMoveWire.isHostProof(targetProof),
              case .object(let proof) = object["proof"], Set(proof.keys) == ["credential", "assertion"], proof["credential"] == .string(assertion.id), proof["assertion"] == expectedAssertion,
              let receiptJSON = object["receipt"] else { throw MemberFailure.malformed }
        let receipt = try HostMoveWire.receipt(receiptJSON, household: info.household, target: environment.origin); guard receipt == prepared.receipt else { throw MemberFailure.scopeMismatch }; return .init(receipt: receipt, wire: json)
    }
    func recoverHostImportAttestation(_ expected: MemberHostImportReceipt, credential: String) async throws -> MemberHostImportAttestation {
        guard expected.targetOrigin == environment.origin.absoluteString,
              expected.archiveDigest.range(of: HostMoveWire.digestPattern, options: .regularExpression) != nil,
              !credential.isEmpty else { throw MemberFailure.invalidInput }
        let (reply, info) = try await read("/member/host-move/imports/" + expected.archiveDigest + "/attest", expectedHousehold: expected.household)
        let json = try decode(MemberJSON.self, reply)
        guard case .object(let value) = json, Set(value.keys) == ["profile", "receipt", "proof", "targetProof"],
              value["profile"] == .string("atarasy.member-host-import-attestation.1"),
              case .string(let targetProof) = value["targetProof"], HostMoveWire.isHostProof(targetProof),
              case .object(let proof) = value["proof"], Set(proof.keys) == ["credential", "assertion"],
              proof["credential"] == .string(credential), case .object(let assertion) = proof["assertion"],
              assertion["id"] == .string(credential), assertion["rawId"] == .string(credential),
              let receiptJSON = value["receipt"] else { throw MemberFailure.malformed }
        let receipt = try HostMoveWire.receipt(receiptJSON, household: info.household, target: environment.origin)
        guard receipt == expected else { throw MemberFailure.scopeMismatch }
        return .init(receipt: receipt, wire: json)
    }

    func hostTerminalProof(_ attestation: MemberHostImportAttestation) async throws -> MemberHostTerminalProof {
        let receipt = attestation.receipt
        guard receipt.sourceOrigin == environment.origin.absoluteString,
              UUID(uuidString: receipt.move)?.uuidString.lowercased() == receipt.move else { throw MemberFailure.invalidInput }
        struct Request: Encodable { let attestation: MemberJSON }
        struct Reply: Decodable { let outcome: MemberHostTerminalOutcome; let proof: String }
        // The source may already have revoked its bearer. The target attestation authorises this lookup.
        let reply = try await send("/member/host-move/" + receipt.move + "/terminal", body: JSONEncoder().encode(Request(attestation: attestation.wire)))
        let terminal = try decode(Reply.self, reply, keys: ["outcome", "proof"])
        guard HostMoveWire.isHostProof(terminal.proof) else { throw MemberFailure.malformed }
        return .init(outcome: terminal.outcome, receipt: receipt, proof: terminal.proof)
    }

    func cancelHostMove(_ receipt: MemberHostImportReceipt) async throws {
        guard receipt.sourceOrigin == environment.origin.absoluteString,
              UUID(uuidString: receipt.move)?.uuidString.lowercased() == receipt.move else { throw MemberFailure.invalidInput }
        let (reply, _) = try await read("/member/host-move/" + receipt.move + "/cancel", body: Data("{}".utf8), expectedHousehold: receipt.household)
        guard reply.status == 204 else { throw MemberFailure.http(reply.status) }
        guard reply.data.isEmpty else { throw MemberFailure.malformed }
    }

    func releaseHostImport(_ terminal: MemberHostTerminalProof) async throws {
        let receipt = terminal.receipt
        guard receipt.targetOrigin == environment.origin.absoluteString,
              receipt.archiveDigest.range(of: HostMoveWire.digestPattern, options: .regularExpression) != nil else { throw MemberFailure.invalidInput }
        struct Request: Encodable { let outcome: MemberHostTerminalOutcome; let proof: String }
        let body = try JSONEncoder().encode(Request(outcome: terminal.outcome, proof: terminal.proof))
        let (reply, _) = try await read("/member/host-move/imports/" + receipt.archiveDigest + "/release", body: body, expectedHousehold: receipt.household)
        guard reply.status == 204 else { throw MemberFailure.http(reply.status) }
        guard reply.data.isEmpty else { throw MemberFailure.malformed }
    }

    func prepareHostRetirement(move: String, attestation: MemberHostImportAttestation) async throws -> PreparedMemberHostRetirement {
        guard UUID(uuidString: move)?.uuidString.lowercased() == move else { throw MemberFailure.invalidInput }
        struct Input: Encodable { let attestation: MemberJSON }
        let (reply, info) = try await read("/member/host-move/" + move + "/retirement/prepare", body: JSONEncoder().encode(Input(attestation: attestation.wire)))
        let object = try HostMoveWire.object(reply.data, keys: ["profile", "move", "attestation", "receiptDigest", "id", "expiresAt", "publicKey"])
        guard object["profile"] as? String == "atarasy.member-host-retirement-review.1", let moveObject = object["move"] as? [String: Any], moveObject["id"] as? String == move, moveObject["household"] as? String == info.household,
              moveObject["sourceOrigin"] as? String == environment.origin.absoluteString, moveObject["digest"] as? String == attestation.receipt.archiveDigest,
              moveObject["state"] as? String == "prepared", let targetText = moveObject["targetOrigin"] as? String, targetText == attestation.receipt.targetOrigin,
              let receiptDigest = object["receiptDigest"] as? String, receiptDigest.range(of: HostMoveWire.digestPattern, options: .regularExpression) != nil,
              let rawAttestation = object["attestation"], let encodedAttestation = try? JSONSerialization.data(withJSONObject: rawAttestation),
              (try? JSONDecoder().decode(MemberJSON.self, from: encodedAttestation)) == attestation.wire else { throw MemberFailure.scopeMismatch }
        return .init(ceremony: try HostMoveWire.ceremony(object, environment: environment, now: now()), targetOrigin: try HostMoveWire.url(targetText), move: move,
                     attestation: attestation.wire, archiveDigest: attestation.receipt.archiveDigest, receiptDigest: receiptDigest)
    }
    func retireHost(_ prepared: PreparedMemberHostRetirement, assertion: MemberPasskeyResponse) async throws -> MemberHostRetirement {
        _ = try HostMoveWire.assertionID(assertion); struct Input: Encodable { let preparation: String; let attestation: MemberJSON; let assertion: MemberPasskeyResponse }
        let (reply, info) = try await read("/member/host-move/" + prepared.move + "/retirement/retire", body: JSONEncoder().encode(Input(preparation: prepared.ceremony.id, attestation: prepared.attestation, assertion: assertion)))
        let value = try decode(MemberHostRetirement.self, reply, keys: ["profile", "move", "household", "targetOrigin", "archiveDigest", "receiptDigest", "retiredAt"])
        guard value.profile == "atarasy.member-host-retirement.1", value.move == prepared.move, value.household == info.household, value.targetOrigin == prepared.targetOrigin.absoluteString,
              value.archiveDigest == prepared.archiveDigest, value.receiptDigest == prepared.receiptDigest, value.retiredAt >= 0 else { throw MemberFailure.scopeMismatch }
        try removeRetiredLocalSession(info); return value
    }
}

public enum MemberHostMovePhase: String, Sendable { case idle, signingIntoTarget, exporting, importing, verifying, readyToRetire, retiring, completed, sourceRetained, unresolved }

@MainActor public final class MemberHostMoveFlow: ObservableObject {
    @Published public private(set) var phase: MemberHostMovePhase = .idle
    @Published public private(set) var notice = ""
    @Published public private(set) var coverage = ""
    @Published public private(set) var targetReceipt: MemberHostImportReceipt?
    public var onRetired: (() -> Void)?
    private let sourceEnvironment: MemberEnvironment, targetEnvironment: MemberEnvironment
    private let source: any MemberHostMoveService, target: any MemberHostMoveService
    private let sourceNode: MemberPrivateNode, targetNode: MemberPrivateNode
    private let sourcePasskeys: any MemberPasskeyAuthorising, targetPasskeys: any MemberPasskeyAuthorising
    private var sourceSession: MemberSessionInfo?, targetSession: MemberSessionInfo?, exported: MemberHostExport?, attestation: MemberHostImportAttestation?
    private var targetRecords: [MemberPrivateNodeRecord] = []
    private let journal: (any MemberHostMoveJournal)?
    @Published private var pending: PendingMemberHostMove?
    private var storageUnavailable = false
    public var canResume: Bool {
        guard let pending else { return false }
        return sourceSession.map { Data($0.household.utf8) == Data(pending.receipt.household.utf8) } ?? true
    }
    public var canCancelPendingMove: Bool { canResume && sourceSession != nil }
    public var canStartMove: Bool { pending == nil && !storageUnavailable && sourceSession != nil }
    private var sessionGeneration: UInt64 = 0
    public init(sourceEnvironment: MemberEnvironment, targetEnvironment: MemberEnvironment, source: any MemberHostMoveService, target: any MemberHostMoveService, sourceNode: MemberPrivateNode, targetNode: MemberPrivateNode, sourcePasskeys: any MemberPasskeyAuthorising, targetPasskeys: any MemberPasskeyAuthorising, journal: (any MemberHostMoveJournal)? = nil) {
        self.journal = journal
        self.sourceEnvironment = sourceEnvironment; self.targetEnvironment = targetEnvironment; self.source = source; self.target = target; self.sourceNode = sourceNode; self.targetNode = targetNode; self.sourcePasskeys = sourcePasskeys; self.targetPasskeys = targetPasskeys
        do {
            pending = try journal?.pendingHostMove(environment: sourceEnvironment)
            if let pending, pending.receipt.targetOrigin != targetEnvironment.origin.absoluteString { throw MemberFailure.scopeMismatch }
        } catch {
            pending = nil
            storageUnavailable = true
        }
    }
    public func setSession(_ value: MemberSessionInfo?) {
        guard sourceSession != value else { return }
        resetSession(value)
    }

    func lock() { pause(keeping: nil) }
    public func pause() { pause(keeping: sourceSession) }

    private func pause(keeping value: MemberSessionInfo?) {
        let previous = targetSession
        resetSession(value, revokeTarget: false)
        let started = sessionGeneration
        Task {
            if let previous {
                await closeTargetSession(previous, started: started)
            } else if started == sessionGeneration {
                await (target as? any MemberFencedHostMoveService)?.lockLocalAccess()
                if started == sessionGeneration { await targetNode.lock() }
            }
        }
    }

    private func resetSession(_ value: MemberSessionInfo?, revokeTarget: Bool = true) {
        if revokeTarget, let targetSession, let targetService = target as? any MemberFencedHostMoveService {
            Task { await targetService.endHostMoveSession(targetSession) }
        }
        sessionGeneration &+= 1
        sourceSession = value; targetSession = nil; targetRecords = []; phase = .idle; targetReceipt = nil; exported = nil; attestation = nil; notice = ""; coverage = ""
    }
    public func prepare() async {
        guard canStartMove, [.idle, .sourceRetained, .unresolved].contains(phase), let sourceSession else { return }
        let started = sessionGeneration
        var imported = false
        var openedTarget: MemberSessionInfo?
        do {
            phase = .signingIntoTarget; notice = L("Sign in at the new host. Your current host stays active.")
            let login = try await target.loginOptions()
            let loginAssertion = try await targetPasskeys.authorise(login, kind: .assertion)
            guard started == sessionGeneration, !Task.isCancelled else { throw CancellationError() }
            let targetSession = try await target.login(ceremony: login, response: loginAssertion)
            openedTarget = targetSession
            guard started == sessionGeneration, !Task.isCancelled else { throw CancellationError() }
            guard targetSession.household == sourceSession.household, targetSession.presenters.sorted() == sourceSession.presenters.sorted() else { throw MemberFailure.scopeMismatch }
            if journal != nil {
                guard let sourcePeer = source as? any MemberFencedHostMoveService,
                      let targetPeer = target as? any MemberFencedHostMoveService else { throw MemberFailure.unavailable }
                try await sourcePeer.verifyHostMoveProtocol(peer: targetEnvironment, household: sourceSession.household)
                try await targetPeer.verifyHostMoveProtocol(peer: sourceEnvironment, household: targetSession.household)
                guard started == sessionGeneration, !Task.isCancelled else { throw CancellationError() }
            }
            phase = .exporting
            async let sourcePermissions = source.permissionList(); let sourceOffers = try await surface(source, presenters: sourceSession.presenters)
            let export = try await source.exportHostMove(to: targetEnvironment), move = try await sourceNode.prepareMove(to: targetEnvironment, session: sourceSession)
            guard started == sessionGeneration, !Task.isCancelled else { throw CancellationError() }
            guard export.privateRecords == move.source else { throw MemberFailure.scopeMismatch }
            phase = .importing; let receipt = try await target.importHostMove(export, privateRecords: move.target); imported = true
            guard try await target.hostImportStatus(digest: export.digest) == receipt else { throw MemberFailure.scopeMismatch }
            let targetState = try await targetNode.open(session: targetSession); guard targetState == .recoveryRequired else { throw MemberFailure.scopeMismatch }
            guard started == sessionGeneration, !Task.isCancelled else { throw CancellationError() }
            try await targetNode.installRecoveredKey(move.key, session: targetSession, expectedRecords: move.target)
            phase = .verifying
            let targetOffers = try await surface(target, presenters: targetSession.presenters), targetPermissions = try await target.permissionList(), originalPermissions = try await sourcePermissions
            guard sourceOffers == targetOffers, originalPermissions.household == targetPermissions.household, originalPermissions.permissions == targetPermissions.permissions, targetPermissions.household == sourceSession.household else { throw MemberFailure.scopeMismatch }
            let proofReview = try await target.prepareHostImportAttestation(digest: export.digest)
            guard proofReview.receipt == receipt else { throw MemberFailure.scopeMismatch }
            let proof = try await targetPasskeys.authorise(proofReview.ceremony, kind: .hostMove)
            guard started == sessionGeneration, !Task.isCancelled else { throw CancellationError() }
            if let journal {
                guard !proof.id.isEmpty, proof.id == proof.rawId else { throw MemberFailure.scopeMismatch }
                let record = PendingMemberHostMove(receipt: receipt, credential: proof.id, attestation: nil)
                try journal.saveHostMove(environment: sourceEnvironment, record: record)
                pending = record
            }
            let attestation = try await target.attestHostImport(proofReview, assertion: proof)
            if let journal, var record = pending {
                record.attestation = attestation.wire
                try journal.saveHostMove(environment: sourceEnvironment, record: record)
                pending = record
            }
            guard started == sessionGeneration else { throw CancellationError() }
            openedTarget = nil
            self.targetSession = targetSession; self.targetRecords = move.target; self.exported = export; self.attestation = attestation; targetReceipt = receipt
            coverage = "\(targetOffers.details.count) offers, \(targetPermissions.permissions.count) permissions and \(move.target.count) encrypted private records verified on \(targetEnvironment.origin.host ?? targetEnvironment.origin.absoluteString)."
            phase = .readyToRetire; notice = L("The new host has everything. Your current host stays active until you close it.")
        } catch {
            await closeTargetSession(openedTarget, started: started)
            guard started == sessionGeneration else { return }
            phase = imported ? .unresolved : .sourceRetained
            if error is CancellationError {
                notice = L("The move stopped. Your current host is unchanged.")
            } else {
                notice = imported ? L("The new host may hold a copy, and your current host is still active. Check the new host before closing the current one.") : L("Nothing was closed. Your current host is still active.")
            }
        }
    }
    public func retireSource() async {
        guard phase == .readyToRetire, let sourceSession, let targetSession, let exported, let attestation else { return }
        let started = sessionGeneration, expectedTargetRecords = targetRecords
        var submitted = false
        do {
            phase = .retiring; let prepared = try await source.prepareHostRetirement(move: exported.id, attestation: attestation), assertion = try await sourcePasskeys.authorise(prepared.ceremony, kind: .hostMove)
            // The member may approve retirement well after the initial import and comparison.
            try await sourceNode.verifyMoveRecords(exported.privateRecords, session: sourceSession)
            try await targetNode.verifyMoveRecords(expectedTargetRecords, session: targetSession)
            guard started == sessionGeneration, !Task.isCancelled else { throw CancellationError() }
            submitted = true
            _ = try await source.retireHost(prepared, assertion: assertion)
            guard started == sessionGeneration else { throw CancellationError() }
            if let pending {
                try await resolve(pending, attestation: attestation, started: started)
            } else {
                phase = .completed; targetRecords = []; notice = L("The move is complete, and your old host is closed."); onRetired?()
            }
        } catch {
            await closeTargetSession(targetSession, started: started)
            guard started == sessionGeneration else { return }
            targetRecords = []; coverage = ""
            phase = submitted ? .unresolved : .sourceRetained
            notice = submitted ? L("We could not confirm that your old host was closed. Do not move again. Check both hosts first.") : L("The move stopped. Your current host is unchanged.")
            return
        }
        await closeTargetSession(targetSession, started: started)
    }
    public func resumePendingMove() async { await resumePendingMove(cancel: false) }
    public func cancelPendingMove() async { await resumePendingMove(cancel: true) }

    private func resumePendingMove(cancel: Bool) async {
        guard canResume, !cancel || canCancelPendingMove, let pending, let journal,
              [.idle, .unresolved, .sourceRetained].contains(phase),
              let sourceService = source as? any MemberFencedHostMoveService,
              let targetService = target as? any MemberFencedHostMoveService else { return }
        let started = sessionGeneration
        var openedTarget: MemberSessionInfo?
        phase = .retiring
        do {
            let login = try await target.loginOptions()
            let proof = try await targetPasskeys.authorise(login, kind: .assertion)
            guard started == sessionGeneration, !Task.isCancelled else { throw CancellationError() }
            guard proof.id == pending.credential, proof.rawId == pending.credential else { throw MemberFailure.scopeMismatch }
            let targetSession = try await target.login(ceremony: login, response: proof)
            openedTarget = targetSession
            guard started == sessionGeneration, !Task.isCancelled else { throw CancellationError() }
            guard Data(targetSession.household.utf8) == Data(pending.receipt.household.utf8) else { throw MemberFailure.scopeMismatch }
            let attestation: MemberHostImportAttestation
            if let wire = pending.attestation {
                attestation = .init(receipt: pending.receipt, wire: wire)
            } else {
                do {
                    attestation = try await targetService.recoverHostImportAttestation(pending.receipt, credential: pending.credential)
                } catch MemberFailure.http(404) {
                    let review = try await target.prepareHostImportAttestation(digest: pending.receipt.archiveDigest)
                    guard review.receipt == pending.receipt else { throw MemberFailure.scopeMismatch }
                    let retry = try await targetPasskeys.authorise(review.ceremony, kind: .hostMove)
                    guard started == sessionGeneration, !Task.isCancelled else { throw CancellationError() }
                    guard retry.id == pending.credential, retry.rawId == pending.credential else { throw MemberFailure.scopeMismatch }
                    attestation = try await target.attestHostImport(review, assertion: retry)
                }
                var record = pending
                record.attestation = attestation.wire
                try journal.saveHostMove(environment: sourceEnvironment, record: record)
                self.pending = record
            }
            if cancel {
                guard started == sessionGeneration, !Task.isCancelled else { throw CancellationError() }
                do { try await sourceService.cancelHostMove(pending.receipt) }
                catch MemberFailure.http(404) {
                    // The source may already be terminal. Only a verified terminal outcome releases the target.
                }
            }
            try await resolve(pending, attestation: attestation, started: started)
        } catch {
            await closeTargetSession(openedTarget, started: started)
            guard started == sessionGeneration else { return }
            phase = .unresolved
            notice = L("The move is still pending. Try again when both hosts are available.")
            return
        }
        await closeTargetSession(openedTarget, started: started)
    }

    private func closeTargetSession(_ session: MemberSessionInfo?, started: UInt64) async {
        guard let session else { return }
        if started == sessionGeneration {
            targetSession = nil
            await targetNode.lock()
        }
        await (target as? any MemberFencedHostMoveService)?.endHostMoveSession(session)
    }

    private func resolve(_ record: PendingMemberHostMove, attestation: MemberHostImportAttestation, started: UInt64) async throws {
        guard let journal,
              let sourceService = source as? any MemberFencedHostMoveService,
              let targetService = target as? any MemberFencedHostMoveService else { throw MemberFailure.unavailable }
        guard started == sessionGeneration, !Task.isCancelled else { throw CancellationError() }
        let terminal = try await sourceService.hostTerminalProof(attestation)
        guard started == sessionGeneration, !Task.isCancelled else { throw CancellationError() }
        try await targetService.releaseHostImport(terminal)
        if terminal.outcome == .retired {
            try await sourceService.discardSavedSession(household: record.receipt.household)
        }
        try journal.forgetHostMove(environment: sourceEnvironment, move: record.receipt.move)
        pending = nil
        guard started == sessionGeneration else { return }
        targetRecords = []
        if terminal.outcome == .retired {
            phase = .completed; notice = L("The move is complete, and your old host is closed."); onRetired?()
        } else {
            phase = .sourceRetained; notice = L("The move was cancelled. Your current host is unchanged.")
        }
    }

    private struct Surface: Equatable { let summaries: [[MemberOfferSummary]]; let details: [String: MemberOfferDetail]; let settlements: [String: ProtocolSettlement] }
    private func surface(_ service: any MemberHostMoveService, presenters: [String]) async throws -> Surface {
        var summaries: [[MemberOfferSummary]] = [], details: [String: MemberOfferDetail] = [:], settlements: [String: ProtocolSettlement] = [:]
        for presenter in presenters.sorted() {
            let rows = try await service.offers(presenter: presenter).sorted { $0.id < $1.id }; summaries.append(rows)
            for row in rows { details[row.id] = try await service.offerDetail(id: row.id); if row.state == "settled" { settlements[row.id] = try await service.settlement(offerID: row.id) } }
        }
        return .init(summaries: summaries, details: details, settlements: settlements)
    }
}
