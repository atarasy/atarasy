import Foundation
import Combine
import CryptoKit

public protocol MemberRecoveryService: Sendable {
    func recoveryKeyStatus() async throws -> MemberRecoveryKeyStatus
    func prepareRecoveryKey(_ key: String, session: MemberSessionInfo) async throws -> PreparedMemberRecoveryKey
    func registerRecoveryKey(_ prepared: PreparedMemberRecoveryKey, assertion: MemberPasskeyResponse) async throws -> MemberRecoveryKeyStatus
    func recoveryParticipant(_ household: String, session: MemberSessionInfo) async throws -> MemberRecoveryParticipantKey
    func recoveryConfiguration() async throws -> MemberRecoveryConfiguration
    func prepareRecoveryConfiguration(_ draft: MemberRecoveryConfigurationDraft, recovererKeyDigest: String, session: MemberSessionInfo) async throws -> PreparedMemberRecoveryConfiguration
    func submitRecoveryConfiguration(_ prepared: PreparedMemberRecoveryConfiguration, assertion: MemberPasskeyResponse) async throws -> MemberRecoveryConfiguration
    func createRecoveryRequest(requesterPublicKey: String, session: MemberSessionInfo) async throws -> MemberRecoveryRequest
    func recoveryRequests() async throws -> [MemberRecoveryRequest]
    func recoveryRequest(id: String) async throws -> MemberRecoveryRequest
    func prepareRecoveryApproval(id: String, release: String, session: MemberSessionInfo) async throws -> PreparedMemberRecoveryApproval
    func approveRecovery(_ prepared: PreparedMemberRecoveryApproval, assertion: MemberPasskeyResponse) async throws -> MemberRecoveryRequest
    func prepareRecoveryCancellation(_ request: MemberRecoveryRequest, session: MemberSessionInfo) async throws -> PreparedMemberRecoveryCancellation
    func cancelRecovery(_ prepared: PreparedMemberRecoveryCancellation, assertion: MemberPasskeyResponse) async throws -> MemberRecoveryRequest
    func recoveryLog() async throws -> MemberRecoveryLog
}
extension MemberClient: MemberRecoveryService {}

@MainActor public final class MemberRecoveryFlow: ObservableObject {
    @Published public private(set) var helperFingerprint: String?
    @Published public private(set) var requesterFingerprint: String?
    @Published public private(set) var keyStatus: MemberRecoveryKeyStatus?
    @Published public private(set) var configuration: MemberRecoveryConfiguration?
    @Published public private(set) var requests: [MemberRecoveryRequest] = []
    @Published public private(set) var log: MemberRecoveryLog?
    @Published public private(set) var notice = ""
    @Published public private(set) var busy = false
    @Published public private(set) var currentHousehold: String?
    public var canConfigure: Bool { noticeChannel != nil }
    private let environment: MemberEnvironment
    private let service: any MemberRecoveryService
    private let privateNode: MemberPrivateNode
    private let passkeys: any MemberPasskeyAuthorising
    private let vault: any MemberRecoveryMaterialVault
    private let noticeChannel: String?
    private var session: MemberSessionInfo?
    private var generation: UInt64 = 0
    public init(environment: MemberEnvironment, service: any MemberRecoveryService, privateNode: MemberPrivateNode, passkeys: any MemberPasskeyAuthorising, vault: any MemberRecoveryMaterialVault, noticeChannel: String?) {
        self.environment = environment; self.service = service; self.privateNode = privateNode; self.passkeys = passkeys; self.vault = vault; self.noticeChannel = noticeChannel
    }
    public func setSession(_ session: MemberSessionInfo?) {
        generation &+= 1; self.session = session; currentHousehold = session?.household; keyStatus = nil; helperFingerprint = nil; requesterFingerprint = nil; configuration = nil; requests = []; log = nil; notice = ""
    }
    func forget(household: String) throws {
        try vault.removeAll(scope: scope(household))
    }
    private func scope(_ household: String) -> String {
        SHA256.hash(data: MemberRecoveryCodec.canonical(["atarasy.private-node-scope.1", environment.name, environment.origin.absoluteString, household])).map { String(format: "%02x", $0) }.joined()
    }
    private func run(_ work: () async throws -> Void) async {
        guard !busy else { return }; busy = true; defer { busy = false }
        do { try await work() } catch is CancellationError { notice = L("Cancelled. Nothing was changed.") }
        catch { notice = L("Recovery is not complete. Your existing records have not been replaced.") }
    }
    public func refresh() async {
        guard let session else { return }
        await run {
            let started = generation, key = try await service.recoveryKeyStatus(), configuration = try await service.recoveryConfiguration(), requests = try await service.recoveryRequests(), log = try await service.recoveryLog()
            guard started == generation else { return }
            helperFingerprint = try vault.agreementKey(scope: scope(session.household), create: false).map { RecoveryWire.keyDigest($0.publicKey) }
            requesterFingerprint = try vault.requesterKey(scope: scope(session.household), create: false).map { RecoveryWire.keyDigest($0.publicKey) }
            self.keyStatus = key; self.configuration = configuration; self.requests = requests; self.log = log; notice = L("Recovery status refreshed.")
        }
    }
    public func registerRecoveryKey() async {
        guard let session else { return }
        await run {
            let started = generation, pair = try vault.agreementKey(scope: scope(session.household), create: true); guard let pair else { throw MemberFailure.storage }
            let prepared = try await service.prepareRecoveryKey(pair.publicKey, session: session)
            guard started == generation, self.session?.id == session.id, !Task.isCancelled else { return }
            let assertion = try await passkeys.authorise(prepared.ceremony, kind: .recovery)
            guard started == generation, self.session?.id == session.id else { return }
            let result = try await service.registerRecoveryKey(prepared, assertion: assertion)
            guard started == generation else { return }
            keyStatus = result
            helperFingerprint = RecoveryWire.keyDigest(pair.publicKey)
            notice = L("This device can now help someone recover, and nothing else.")
        }
    }
    public func configure(recoverer: String, fingerprint: String) async {
        guard let session, let noticeChannel, !recoverer.isEmpty, recoverer != session.household else { notice = L("Recovery needs a separate notice channel and a different person to help."); return }
        await run {
            let started = generation
            let current = try await service.recoveryConfiguration()
            let nextEpoch = (current.epoch ?? 0).addingReportingOverflow(1)
            guard !nextEpoch.overflow, (1...Canonical.maximumInteger).contains(nextEpoch.partialValue) else { throw MemberFailure.malformed }
            let epoch = nextEpoch.partialValue
            let participant = try await service.recoveryParticipant(recoverer, session: session)
            guard started == generation, !Task.isCancelled else { return }
            guard participant.household == recoverer else { throw MemberFailure.scopeMismatch }
            guard matchesFingerprint(fingerprint, publicKey: participant.publicKey) else { return }
            let key = try await privateNode.recoveryKey(session: session)
            guard started == generation, !Task.isCancelled else { return }
            let shares = try MemberRecoveryShares.split(key: key)
            let digest = try MemberRecoveryShares.digest(key)
            guard let device = shares.first(where: { $0.participant == .device }), let recovererShare = shares.first(where: { $0.participant == .recoverer }), let host = shares.first(where: { $0.participant == .host }) else { throw MemberFailure.storage }
            let context = MemberRecoveryPacketContext(purpose: "recoverer-share", owner: session.household, recoverer: recoverer, reference: "configuration", epoch: epoch)
            let packet = try MemberRecoveryPackets.seal(recovererShare.bytes, recipientPublicKey: participant.publicKey, context: context)
            let draft = MemberRecoveryConfigurationDraft(epoch: epoch, recoverer: recoverer, keyDigest: digest, hostShare: MemberRecoveryCodec.b64(host.bytes), recovererPacket: packet, noticeChannel: noticeChannel)
            let prepared = try await service.prepareRecoveryConfiguration(draft, recovererKeyDigest: participant.keyDigest, session: session)
            guard started == generation, self.session?.id == session.id, !Task.isCancelled else { return }
            let assertion = try await passkeys.authorise(prepared.ceremony, kind: .recovery)
            guard started == generation, self.session?.id == session.id else { return }
            let result = try await service.submitRecoveryConfiguration(prepared, assertion: assertion)
            guard started == generation, !Task.isCancelled else { return }
            configuration = result
            try vault.saveDeviceShare(device, scope: scope(session.household), epoch: epoch); notice = L("Recovery is set up with this device, your helper and the host.")
        }
    }
    public func beginLostDeviceRecovery(fingerprint: String) async {
        guard let session else { return }
        await run {
            let started = generation
            guard let policy = try await confirmedPolicy(session, fingerprint: fingerprint), started == generation, !Task.isCancelled else { return }
            guard let pair = try vault.requesterKey(scope: scope(session.household), create: true) else { throw MemberFailure.storage }
            let request = try await service.createRecoveryRequest(requesterPublicKey: pair.publicKey, session: session)
            guard request.owner == policy.owner, request.recoverer == policy.recoverer, request.epoch == policy.epoch else { throw MemberFailure.scopeMismatch }
            guard started == generation else { return }; requesterFingerprint = RecoveryWire.keyDigest(pair.publicKey); requests.removeAll { $0.id == request.id }; requests.append(request); requests.sort { $0.id < $1.id }; notice = L("Waiting for your helper and the separate notice.")
        }
    }
    public func approve(_ request: MemberRecoveryRequest, fingerprint: String) async {
        guard let session, request.recoverer == session.household, request.state == "pending", let packet = request.recovererPacket else { return }
        await run {
            guard matchesFingerprint(fingerprint, publicKey: request.requesterPublicKey) else { return }
            let started = generation, pair = try vault.agreementKey(scope: scope(session.household), create: false); guard let pair else { throw MemberFailure.storage }
            let inbound = MemberRecoveryPacketContext(purpose: "recoverer-share", owner: request.owner, recoverer: request.recoverer, reference: "configuration", epoch: request.epoch)
            let clear = try MemberRecoveryPackets.open(packet, recipient: pair, context: inbound), share = try MemberRecoveryShare(participant: .recoverer, bytes: clear)
            let outbound = MemberRecoveryPacketContext(purpose: "requester-release", owner: request.owner, recoverer: request.recoverer, reference: request.id, epoch: request.epoch)
            let release = try MemberRecoveryPackets.sealRelease(share, helper: pair, requester: request.requesterPublicKey, context: outbound)
            let prepared = try await service.prepareRecoveryApproval(id: request.id, release: release, session: session)
            guard started == generation, self.session?.id == session.id, !Task.isCancelled else { return }
            guard prepared.request == request else { throw MemberFailure.scopeMismatch }
            let assertion = try await passkeys.authorise(prepared.ceremony, kind: .recovery)
            guard started == generation else { return }; let result = try await service.approveRecovery(prepared, assertion: assertion)
            requests.removeAll { $0.id == result.id }; requests.append(result); requests.sort { $0.id < $1.id }; notice = L("Your approval was recorded. It gives no access to everyday records.")
        }
    }
    private func matchesFingerprint(_ input: String, publicKey: String) -> Bool {
        matchesFingerprint(input, expected: RecoveryWire.keyDigest(publicKey))
    }
    private func matchesFingerprint(_ input: String, expected: String?) -> Bool {
        let confirmed = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard confirmed == expected else {
            notice = L("The recovery fingerprint does not match. No share was sent.")
            return false
        }
        return true
    }
    private func confirmedPolicy(_ session: MemberSessionInfo, fingerprint: String) async throws -> MemberRecoveryConfiguration? {
        let started = generation
        let policy = try await service.recoveryConfiguration()
        guard started == generation, !Task.isCancelled else { return nil }
        guard policy.owner == session.household else { throw MemberFailure.scopeMismatch }
        guard policy.configured else { throw MemberFailure.unavailable }
        return matchesFingerprint(fingerprint, expected: policy.recovererKeyDigest) ? policy : nil
    }
    public func cancel(_ request: MemberRecoveryRequest) async {
        guard let session, request.owner == session.household, ["pending", "approved"].contains(request.state) else { return }
        await run {
            let started = generation
            let prepared = try await service.prepareRecoveryCancellation(request, session: session)
            guard started == generation, !Task.isCancelled else { return }
            guard prepared.request == request else { throw MemberFailure.scopeMismatch }
            let assertion = try await passkeys.authorise(prepared.ceremony, kind: .recovery)
            guard started == generation, !Task.isCancelled else { return }
            let result = try await service.cancelRecovery(prepared, assertion: assertion)
            guard started == generation, !Task.isCancelled else { return }
            if let index = requests.firstIndex(where: { $0.id == result.id }) { requests[index] = result }
            notice = L("Recovery request cancelled. You can begin a new request.")
        }
    }

    public func finish(_ request: MemberRecoveryRequest, fingerprint: String) async {
        guard let session, request.owner == session.household else { return }
        await run {
            let started = generation
            guard let policy = try await confirmedPolicy(session, fingerprint: fingerprint), started == generation else { return }
            guard request.recoverer == policy.recoverer, request.epoch == policy.epoch else { throw MemberFailure.scopeMismatch }
            let latest = try await service.recoveryRequest(id: request.id)
            guard started == generation, !Task.isCancelled else { return }
            guard latest.state == "completed", let release = latest.release, let hostEncoded = latest.hostShare, let expected = latest.keyDigest,
                  let requester = try vault.requesterKey(scope: scope(session.household), create: false) else { throw MemberFailure.unavailable }
            guard latest.owner == policy.owner, latest.recoverer == policy.recoverer, latest.epoch == policy.epoch,
                  latest.requesterPublicKey == requester.publicKey, expected == policy.keyDigest else { throw MemberFailure.scopeMismatch }
            let helper = try await service.recoveryParticipant(latest.recoverer, session: session)
            guard started == generation, !Task.isCancelled else { return }
            guard helper.keyDigest == policy.recovererKeyDigest else { throw MemberFailure.scopeMismatch }
            let context = MemberRecoveryPacketContext(purpose: "requester-release", owner: latest.owner, recoverer: latest.recoverer, reference: latest.id, epoch: latest.epoch)
            let recovererShare = try MemberRecoveryPackets.openRelease(release, requester: requester, helper: helper.publicKey, context: context)
            let hostShare = try MemberRecoveryShare(participant: .host, bytes: MemberRecoveryCodec.data(hostEncoded))
            let key = try MemberRecoveryShares.recover(recovererShare, hostShare)
            guard try MemberRecoveryShares.digest(key) == expected else { throw MemberFailure.storage }
            try await privateNode.installRecoveredKey(key, session: session); try vault.removeRequesterKey(scope: scope(session.household)); requesterFingerprint = nil; requests = try await service.recoveryRequests(); log = try await service.recoveryLog(); notice = L("Recovery is complete. The separate notice was delivered.")
        }
    }
}
