import Foundation
import Security
import LocalAuthentication
import CryptoKit

public struct StoredMemberSession: Codable, Sendable {
    public let token: String
    public let info: MemberSessionInfo
}
public protocol MemberSessionVault: Sendable {
    func load(environment: MemberEnvironment, household: String) throws -> StoredMemberSession?
    func save(_ session: StoredMemberSession, environment: MemberEnvironment) throws
    func remove(environment: MemberEnvironment, household: String) throws
}
/// The client holds this session only while its in-memory access is active.
public struct TransientMemberSessionVault: MemberSessionVault {
    public init() {}
    public func load(environment: MemberEnvironment, household: String) throws -> StoredMemberSession? { nil }
    public func save(_ session: StoredMemberSession, environment: MemberEnvironment) throws {}
    public func remove(environment: MemberEnvironment, household: String) throws {}
}
public protocol MemberCleanupJournal: Sendable {
    func pendingCleanup(environment: MemberEnvironment) throws -> String?
    func recordCleanup(environment: MemberEnvironment, household: String) throws
    func completeCleanup(environment: MemberEnvironment, household: String) throws
}

public protocol MemberLeaveConfirmationJournal: Sendable {
    func pendingLeaveConfirmations(environment: MemberEnvironment) throws -> [MemberLeaveConfirmation]
    func saveLeaveConfirmation(environment: MemberEnvironment, record: MemberLeaveConfirmation) throws
    func forgetLeaveConfirmation(environment: MemberEnvironment, preparation: String) throws
}

public final class KeychainMemberSessionVault: MemberSessionVault, MemberCleanupJournal, MemberLeaveConfirmationJournal, MemberHostMoveJournal, Sendable {
    private static let confirmationLock = NSLock()
    private static let leaveConfirmationLimit = 16
    private static let leaveConfirmationBytes = leaveConfirmationLimit * 8_192
    private let namespace: String
    public init(namespace: String) throws {
        guard !namespace.isEmpty else { throw MemberFailure.invalidInput }
        self.namespace = namespace
    }
    private func query(_ environment: MemberEnvironment, _ household: String, purpose: String = "member-session") -> [String: Any] {
        let scope = try! JSONEncoder().encode([environment.name, environment.origin.absoluteString])
        let hash = SHA256.hash(data: scope).map { String(format: "%02x", $0) }.joined()
        return [kSecClass as String: kSecClassGenericPassword,
                kSecAttrService as String: namespace + "." + purpose + "." + hash,
                kSecAttrAccount as String: Data(household.utf8).base64EncodedString(),
                kSecAttrSynchronizable as String: false]
    }
    private func data(matching query: [String: Any]) throws -> Data? {
        var q = query; q[kSecReturnData as String] = true; q[kSecMatchLimit as String] = kSecMatchLimitOne; let context = LAContext(); context.interactionNotAllowed = true; q[kSecUseAuthenticationContext as String] = context
        var result: CFTypeRef?
        let status = SecItemCopyMatching(q as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = result as? Data else { throw MemberFailure.storage }
        return data
    }

    public func load(environment: MemberEnvironment, household: String) throws -> StoredMemberSession? {
        guard let data = try data(matching: query(environment, household)) else { return nil }
        guard let value = try? JSONDecoder().decode(StoredMemberSession.self, from: data),
              Data(value.info.household.utf8) == Data(household.utf8) else { throw MemberFailure.storage }
        return value
    }
    public func save(_ session: StoredMemberSession, environment: MemberEnvironment) throws {
        let q = query(environment, session.info.household)
        let data = try JSONEncoder().encode(session)
        let attributes: [String: Any] = [kSecValueData as String: data, kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly]
        var create = q; create.merge(attributes) { _, new in new }
        let status = SecItemAdd(create as CFDictionary, nil)
        if status == errSecDuplicateItem {
            guard SecItemUpdate(q as CFDictionary, attributes as CFDictionary) == errSecSuccess else { throw MemberFailure.storage }
        } else if status != errSecSuccess { throw MemberFailure.storage }
    }
    public func remove(environment: MemberEnvironment, household: String) throws {
        let status = SecItemDelete(query(environment, household) as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw MemberFailure.storage }
    }

    public func pendingCleanup(environment: MemberEnvironment) throws -> String? {
        let query = query(environment, "pending", purpose: "member-cleanup")
        guard let data = try data(matching: query) else { return nil }
        guard (1...2_048).contains(data.count), let household = String(data: data, encoding: .utf8) else { throw MemberFailure.storage }
        return household
    }

    public func recordCleanup(environment: MemberEnvironment, household: String) throws {
        let data = Data(household.utf8)
        guard (1...2_048).contains(data.count) else { throw MemberFailure.storage }
        var entry = query(environment, "pending", purpose: "member-cleanup")
        entry[kSecValueData as String] = data
        entry[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        let status = SecItemAdd(entry as CFDictionary, nil)
        if status == errSecDuplicateItem,
           let existing = try pendingCleanup(environment: environment), Data(existing.utf8) == data { return }
        guard status == errSecSuccess else { throw MemberFailure.storage }
    }

    public func completeCleanup(environment: MemberEnvironment, household: String) throws {
        guard let existing = try pendingCleanup(environment: environment) else { return }
        guard Data(existing.utf8) == Data(household.utf8) else { throw MemberFailure.storage }
        let status = SecItemDelete(query(environment, "pending", purpose: "member-cleanup") as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw MemberFailure.storage }
    }

    public func pendingLeaveConfirmations(environment: MemberEnvironment) throws -> [MemberLeaveConfirmation] {
        try Self.confirmationLock.withLock { try loadLeaveConfirmations(environment: environment) }
    }

    private func loadLeaveConfirmations(environment: MemberEnvironment) throws -> [MemberLeaveConfirmation] {
        guard let data = try data(matching: query(environment, "pending", purpose: "member-leave-confirmation")) else { return [] }
        guard (1...Self.leaveConfirmationBytes).contains(data.count) else { throw MemberFailure.storage }
        let decoder = JSONDecoder()
        let records: [MemberLeaveConfirmation]
        if let decoded = try? decoder.decode([MemberLeaveConfirmation].self, from: data) {
            records = decoded
        } else if let legacy = try? decoder.decode(MemberLeaveConfirmation.self, from: data) {
            // Existing installations may have the original single record.
            records = [legacy]
        } else {
            throw MemberFailure.storage
        }
        guard (1...Self.leaveConfirmationLimit).contains(records.count),
              Set(records.map(\.preparation)).count == records.count else { throw MemberFailure.storage }
        for record in records { try record.validate() }
        return records
    }

    public func saveLeaveConfirmation(environment: MemberEnvironment, record: MemberLeaveConfirmation) throws {
        try Self.confirmationLock.withLock {
            try record.validate()
            let current = try loadLeaveConfirmations(environment: environment)
            if let existing = current.first(where: { $0.preparation == record.preparation }) {
                guard Data(existing.household.utf8) == Data(record.household.utf8),
                      existing.credential == record.credential,
                      existing.capability == record.capability else { throw MemberFailure.storage }
                return
            }
            try writeLeaveConfirmations(current + [record], environment: environment, replacing: !current.isEmpty)
        }
    }

    public func forgetLeaveConfirmation(environment: MemberEnvironment, preparation: String) throws {
        try Self.confirmationLock.withLock {
            let current = try loadLeaveConfirmations(environment: environment)
            let remaining = current.filter { $0.preparation != preparation }
            guard remaining.count != current.count else { return }
            try writeLeaveConfirmations(remaining, environment: environment, replacing: true)
        }
    }

    private func writeLeaveConfirmations(_ records: [MemberLeaveConfirmation], environment: MemberEnvironment,
                                         replacing: Bool) throws {
        var entry = query(environment, "pending", purpose: "member-leave-confirmation")
        if records.isEmpty {
            let status = SecItemDelete(entry as CFDictionary)
            guard status == errSecSuccess || status == errSecItemNotFound else { throw MemberFailure.storage }
            return
        }
        guard records.count <= Self.leaveConfirmationLimit else { throw MemberFailure.storage }
        let data = try JSONEncoder().encode(records)
        guard data.count <= Self.leaveConfirmationBytes else { throw MemberFailure.storage }
        if replacing {
            let attributes = [kSecValueData as String: data]
            guard SecItemUpdate(entry as CFDictionary, attributes as CFDictionary) == errSecSuccess else { throw MemberFailure.storage }
        } else {
            entry[kSecValueData as String] = data
            entry[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
            guard SecItemAdd(entry as CFDictionary, nil) == errSecSuccess else { throw MemberFailure.storage }
        }
    }

    public func pendingHostMove(environment: MemberEnvironment) throws -> PendingMemberHostMove? {
        try Self.confirmationLock.withLock { try loadHostMove(environment: environment) }
    }

    private func hostMoveEntry(_ environment: MemberEnvironment) -> [String: Any] {
        query(environment, "pending", purpose: "member-host-move")
    }

    private func loadHostMove(environment: MemberEnvironment) throws -> PendingMemberHostMove? {
        guard let data = try data(matching: hostMoveEntry(environment)) else { return nil }
        guard (1...32_768).contains(data.count),
              let record = try? JSONDecoder().decode(PendingMemberHostMove.self, from: data),
              record.receipt.sourceOrigin == environment.origin.absoluteString,
              UUID(uuidString: record.receipt.move)?.uuidString.lowercased() == record.receipt.move,
              !record.receipt.household.isEmpty, !record.credential.isEmpty else { throw MemberFailure.storage }
        return record
    }

    public func saveHostMove(environment: MemberEnvironment, record: PendingMemberHostMove) throws {
        try Self.confirmationLock.withLock {
            let data = try JSONEncoder().encode(record)
            guard record.receipt.sourceOrigin == environment.origin.absoluteString, (1...32_768).contains(data.count) else { throw MemberFailure.storage }
            var entry = hostMoveEntry(environment)
            if let prior = try loadHostMove(environment: environment) {
                guard prior.receipt == record.receipt, prior.credential == record.credential,
                      prior.attestation == nil || prior.attestation == record.attestation else { throw MemberFailure.storage }
                guard SecItemUpdate(entry as CFDictionary, [kSecValueData as String: data] as CFDictionary) == errSecSuccess else { throw MemberFailure.storage }
            } else {
                entry[kSecValueData as String] = data
                entry[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
                guard SecItemAdd(entry as CFDictionary, nil) == errSecSuccess else { throw MemberFailure.storage }
            }
        }
    }

    public func forgetHostMove(environment: MemberEnvironment, move: String) throws {
        try Self.confirmationLock.withLock {
            guard let prior = try loadHostMove(environment: environment) else { return }
            guard prior.receipt.move == move else { throw MemberFailure.storage }
            let status = SecItemDelete(hostMoveEntry(environment) as CFDictionary)
            guard status == errSecSuccess || status == errSecItemNotFound else { throw MemberFailure.storage }
        }
    }

}
