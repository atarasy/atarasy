import Foundation
import Combine
import CryptoKit

public protocol MemberAccountService: MemberProposalService {
    func registrationOptions(invitation: String) async throws -> MemberCeremony
    func loginOptions() async throws -> MemberCeremony
    func register(ceremony: MemberCeremony, response: MemberPasskeyResponse) async throws
    func login(ceremony: MemberCeremony, response: MemberPasskeyResponse) async throws -> MemberSessionInfo
    func restore(household: String) async throws -> MemberSessionInfo?
    func unsignedMandates() async throws -> [MemberMandate]
    func prepareMandate(_ selected: MemberMandate) async throws -> MemberMandateReview
    func submitMandate(_ review: MemberMandateReview, assertion: MemberPasskeyResponse) async throws
    func effectiveMandates() async throws -> [MemberMandate]
    func mandateChanges() async throws -> [MemberMandateChange]
    func prepareMandateChange(_ mandate: MemberMandate) async throws -> PreparedMemberMandateChange
    func prepareMandateSignature(_ id: String) async throws -> PreparedMemberMandateChange
    func submitMandateChange(_ prepared: PreparedMemberMandateChange, assertion: MemberPasskeyResponse) async throws -> MemberMandateChange
    func cancelMandateChange(_ id: String) async throws -> MemberMandateChange
    func logout() async throws -> MemberLogoutOutcome
    func lockLocalAccess() async
    func forgetSavedSession(household: String) async throws
    func registerRefresh(token: Data, apnsEnvironment: MemberAPNSEnvironment) async throws -> MemberRefreshSubscription
    func disableRefresh() async throws -> MemberRefreshSubscription
    /// §14.3. Apple Guideline 5.1.1(v) account deletion.
    func leaveStatus() async throws -> MemberLeaveStatus
    func prepareLeave() async throws -> PreparedMemberLeave
    func prepareLeave(confirmationDigest: String?) async throws -> PreparedMemberLeave
    func leaveOutcome(_ record: MemberLeaveConfirmation) async throws -> MemberLeaveOutcome
    func leave(_ prepared: PreparedMemberLeave, assertion: MemberPasskeyResponse) async throws -> MemberLeft
    func exportAccount() async throws -> MemberExport
}
extension MemberClient: MemberAccountService {}
public extension MemberAccountService {
    func unsignedMandates() async throws -> [MemberMandate] { throw MemberFailure.unavailable }
    func prepareMandate(_ selected: MemberMandate) async throws -> MemberMandateReview { throw MemberFailure.unavailable }
    func submitMandate(_ review: MemberMandateReview, assertion: MemberPasskeyResponse) async throws { throw MemberFailure.unavailable }
    func effectiveMandates() async throws -> [MemberMandate] { throw MemberFailure.unavailable }
    func mandateChanges() async throws -> [MemberMandateChange] { throw MemberFailure.unavailable }
    func prepareMandateChange(_ mandate: MemberMandate) async throws -> PreparedMemberMandateChange { throw MemberFailure.unavailable }
    func prepareMandateSignature(_ id: String) async throws -> PreparedMemberMandateChange { throw MemberFailure.unavailable }
    func submitMandateChange(_ prepared: PreparedMemberMandateChange, assertion: MemberPasskeyResponse) async throws -> MemberMandateChange { throw MemberFailure.unavailable }
    func cancelMandateChange(_ id: String) async throws -> MemberMandateChange { throw MemberFailure.unavailable }
    func lockLocalAccess() async {}
    func forgetSavedSession(household: String) async throws {}
    func registerRefresh(token: Data, apnsEnvironment: MemberAPNSEnvironment) async throws -> MemberRefreshSubscription { throw MemberFailure.unavailable }
    func disableRefresh() async throws -> MemberRefreshSubscription { throw MemberFailure.unavailable }
    func leaveStatus() async throws -> MemberLeaveStatus { throw MemberFailure.unavailable }
    func prepareLeave() async throws -> PreparedMemberLeave { throw MemberFailure.unavailable }
    func prepareLeave(confirmationDigest: String?) async throws -> PreparedMemberLeave {
        guard confirmationDigest == nil else { throw MemberFailure.unavailable }
        return try await prepareLeave()
    }
    func leaveOutcome(_ record: MemberLeaveConfirmation) async throws -> MemberLeaveOutcome { throw MemberFailure.unavailable }
    func leave(_ prepared: PreparedMemberLeave, assertion: MemberPasskeyResponse) async throws -> MemberLeft { throw MemberFailure.unavailable }
    func exportAccount() async throws -> MemberExport { throw MemberFailure.unavailable }
}

public enum MemberLeavePhase: String, Sendable { case idle, checkingStatus, blocked, ready, signing, done, failed }

@MainActor public final class MemberAccount: ObservableObject {
    @Published public private(set) var session: MemberSessionInfo? { didSet { statements?.setSession(session); decisions?.setSession(session); withdrawals?.setSession(session); permissions?.setSession(session); permissionRequests?.setSession(session); recovery?.setSession(session); hostMove?.setSession(session); mandates = []; mandateReview = nil; effectiveMandates = []; mandateChanges = []; preparedMandateChange = nil; dialsNotice = ""; leavePhase = .idle; leaveBlockers = []; leaveResult = nil; leaveNotice = ""; leaveExport = nil; leaveExportNotice = ""; if session == nil { privateNodeState = .locked; privateNodeNotice = ""; refreshSubscription = nil; refreshNotice = ""; if let privateNode { Task { await privateNode.lock() } } } } }
    @Published public private(set) var busy = false
    @Published public private(set) var notice = ""
    @Published public private(set) var mandates: [MemberMandate] = []
    @Published public private(set) var mandateReview: MemberMandateReview?
    @Published public private(set) var mandateNotice = ""
    @Published public private(set) var effectiveMandates: [MemberMandate] = []
    @Published public private(set) var mandateChanges: [MemberMandateChange] = []
    @Published public private(set) var preparedMandateChange: PreparedMemberMandateChange?
    @Published public private(set) var dialsNotice = ""
    @Published public private(set) var privateNodeState: MemberPrivateNodeState = .locked
    @Published public private(set) var privateNodeNotice = ""
    /// The host holds records this device's key cannot open, as opposed to a read that failed.
    @Published public private(set) var privateNodeKeyMismatch = false
    @Published public private(set) var refreshSubscription: MemberRefreshSubscription?
    @Published public private(set) var refreshNotice = ""
    @Published public private(set) var leavePhase: MemberLeavePhase = .idle
    @Published public private(set) var leaveBlockers: [MemberLeaveBlocker] = []
    @Published public private(set) var leaveResult: MemberLeft?
    @Published public private(set) var leaveNotice = ""
    @Published public private(set) var leaveExport: MemberExport?
    @Published public private(set) var leaveExportNotice = ""
    public let statements: MemberStatementFlow?
    public let permissionRequests: MemberPermissionRequests?
    public let permissions: MemberPermissions?
    public let withdrawals: MemberWithdrawalFlow?
    public let decisions: MemberDigitalFlow?
    public let proposals: MemberProposals
    public let recovery: MemberRecoveryFlow?
    public let hostMove: MemberHostMoveFlow?
    private let privateNode: MemberPrivateNode?
    private let service: any MemberAccountService
    private let passkeys: any MemberPasskeyAuthorising
    /// §14.3. The device's own journal, cleared when the account is deleted.
    private let operations: (any MemberOperationStore)?
    private let cleanupJournal: (journal: any MemberCleanupJournal, environment: MemberEnvironment)?
    private let confirmAfterRestart: Bool
    private var confirmationJournal: (any MemberLeaveConfirmationJournal)? {
        cleanupJournal?.journal as? any MemberLeaveConfirmationJournal
    }
    private var pendingCleanupInMemory: String?
    private var generation: UInt64 = 0
    public init(service: any MemberAccountService, passkeys: any MemberPasskeyAuthorising, statements: MemberStatementFlow? = nil, decisions: MemberDigitalFlow? = nil, withdrawals: MemberWithdrawalFlow? = nil, permissions: MemberPermissions? = nil, permissionRequests: MemberPermissionRequests? = nil, privateNode: MemberPrivateNode? = nil, recovery: MemberRecoveryFlow? = nil, hostMove: MemberHostMoveFlow? = nil, operations: (any MemberOperationStore)? = nil, cleanupJournal: (journal: any MemberCleanupJournal, environment: MemberEnvironment)? = nil, confirmAfterRestart: Bool = false) {
        self.cleanupJournal = cleanupJournal
        self.confirmAfterRestart = confirmAfterRestart
        self.operations = operations
        self.service = service; self.passkeys = passkeys; self.statements = statements; self.decisions = decisions; self.withdrawals = withdrawals; self.permissions = permissions; self.permissionRequests = permissionRequests; self.privateNode = privateNode; self.recovery = recovery; self.hostMove = hostMove
        proposals = MemberProposals(service: service)
        proposals.onSessionUnavailable = { [weak self] in
            guard let self else { return }
            self.generation &+= 1; self.session = nil
            self.notice = L("You have been signed out. Sign in again.")
        }
        hostMove?.onRetired = { [weak self] in self?.generation &+= 1; self?.session = nil; self?.notice = L("Your data has moved. Sign in at the new host.") }
    }
    // Closing hides late results. A verification already sent can still complete on the service.
    public func close() { generation &+= 1; hostMove?.lock(); session = nil; proposals.setSession(nil); privateNodeState = .locked; privateNodeNotice = ""; notice = "" }
    /// Clears all decrypted account state immediately. Service work is fenced separately so a
    /// response that arrives after device lock cannot repopulate this account object.
    public func lock() { close(); Task { await service.lockLocalAccess() } }
    public var protectedAccessReady: Bool { privateNode == nil || privateNodeState == .ready }
    private func openPrivateNode(_ info: MemberSessionInfo) async {
        guard let privateNode else { privateNodeState = .ready; return }
        privateNodeState = .locked; privateNodeKeyMismatch = false; privateNodeNotice = L("Opening your records.")
        do {
            let result = try await privateNode.open(session: info); privateNodeState = result; await recovery?.refresh()
            privateNodeNotice = result == .ready ? L("Your records are encrypted on this device before they are stored.") : L("This device cannot open your encrypted records. Use Recovery to restore access.")
        } catch is CryptoKitError {
            // The records on the host were sealed with a key this device does not hold, typically
            // because another device signed in to the same household and set them up first. Nothing
            // here can make them readable; the way out is recovery or leaving and joining again.
            privateNodeState = .locked; privateNodeKeyMismatch = true
            privateNodeNotice = L("This device's key does not match your encrypted records. They may have been set up on another device. Use Recovery, or delete this account and join again with a new invitation.")
        } catch MemberFailure.scopeMismatch {
            privateNodeState = .locked; privateNodeKeyMismatch = true
            privateNodeNotice = L("This device's key does not match your encrypted records. They may have been set up on another device. Use Recovery, or delete this account and join again with a new invitation.")
        } catch { privateNodeState = .locked; privateNodeNotice = L("Your records could not be opened on this device. Check your connection and try again.") }
    }
    /// Opens the private node again for the current session, after a failure that may have been transient.
    public func retryPrivateNode() async {
        guard let session, !busy else { return }
        await openPrivateNode(session)
    }
    public func clearExpired(now: Int64) {
        if let session, session.expiresAt <= now { self.session = nil; proposals.setSession(nil); notice = L("Your sign-in expired. Sign in again.") }
    }
    private func message(_ error: Error) -> String {
        switch error {
        case is CancellationError, NativePasskeyFailure.cancelled: return L("Passkey cancelled. Nothing was sent.")
        case MemberFailure.uncertainVerification: return L("We could not confirm the result. Do not repeat it. Sign in again, or ask for a new invitation to register.")
        case MemberFailure.remoteLogoutUnconfirmed: return L("Signed out on this device. We could not confirm the sign-out on the server.")
        case MemberFailure.storage: return L("Secure storage on this device could not be updated. Sign-out may be incomplete here.")
        case MemberFailure.expired, MemberFailure.http(401): return L("This is no longer available. Start again.")
        default: return L("This could not be completed. Check your connection and try again.")
        }
    }
    private func run(_ work: () async throws -> Void) async {
        guard !busy else { return }
        busy = true; notice = ""; let started = generation
        defer { busy = false }
        do { try await work() }
        catch { if started == generation { notice = message(error) } }
    }
    public func enrol(invitation: String) async {
        guard session == nil else { return }
        await run {
            let started = generation
            guard await finishPendingCleanup(), started == generation else { return }
            let ceremony = try await service.registrationOptions(invitation: invitation)
            try Task.checkCancellation(); guard started == generation else { return }
            let response = try await passkeys.authorise(ceremony, kind: .registration)
            try Task.checkCancellation(); guard started == generation else { return }
            try await service.register(ceremony: ceremony, response: response)
            guard started == generation else { return }
            notice = L("Passkey registered. Sign in to continue.")
        }
    }
    public func signIn() async {
        guard session == nil else { return }
        await run {
            let started = generation
            guard await finishPendingCleanup(), started == generation else { return }
            let ceremony = try await service.loginOptions()
            try Task.checkCancellation(); guard started == generation else { return }
            let response = try await passkeys.authorise(ceremony, kind: .assertion)
            try Task.checkCancellation(); guard started == generation else { return }
            let info = try await service.login(ceremony: ceremony, response: response)
            guard started == generation else { return }
            session = info; proposals.setSession(info); await openPrivateNode(info); notice = L("Signed in.")
        }
    }
    public func restore(household: String) async {
        guard session == nil else { return }
        await run {
            let started = generation
            guard await finishPendingCleanup(), started == generation else { return }
            let info = try await service.restore(household: household)
            guard started == generation else { return }
            session = info; proposals.setSession(info); if let info { await openPrivateNode(info) }; notice = info == nil ? L("No saved sign-in was found for this account.") : L("Signed in.")
        }
    }
    public func signOut() async {
        await run {
            if session != nil { _ = try? await service.disableRefresh() }
            session = nil; proposals.setSession(nil)
            let started = generation
            let result = try await service.logout()
            guard started == generation else { return }
            notice = switch result { case .revoked: L("Signed out."); case .noLocalSession: L("You were not signed in on this device.") }
        }
    }
    public func registerRefresh(token: Data, apnsEnvironment: MemberAPNSEnvironment) async {
        guard let expected = session?.id else { return }
        do {
            let value = try await service.registerRefresh(token: token, apnsEnvironment: apnsEnvironment)
            guard session?.id == expected else { return }
            refreshSubscription = value; refreshNotice = L("Update notifications are on. They never contain what was proposed.")
        } catch {
            guard session?.id == expected else { return }
            refreshSubscription = nil; refreshNotice = L("Update notifications are unavailable. Pull down to refresh.")
        }
    }
    @discardableResult public func receiveRefreshHint(_ data: Data) async -> Bool {
        guard MemberRefreshHint.validate(data), session != nil else { return false }
        proposals.markStale(); refreshNotice = L("Something new arrived. Checking your shops.")
        await proposals.refresh()
        guard session != nil else { refreshNotice = L("Access was refused while checking for updates. Sign in again."); return true }
        refreshNotice = proposals.incomplete ? L("Some shops could not be reached. This list may be incomplete.") : ""
        return true
    }
    public func refreshMandates() async {
        guard session != nil else { return }
        await run {
            let started = generation; mandateReview = nil; mandates = []; mandateNotice = ""
            let values = try await service.unsignedMandates()
            guard started == generation, session != nil else { return }
            mandates = values; mandateNotice = ""
        }
    }
    public func reviewMandate(_ selected: MemberMandate) async {
        guard session != nil else { return }
        await run {
            let started = generation; mandateReview = nil; mandateNotice = ""
            let value = try await service.prepareMandate(selected)
            guard started == generation, session != nil else { return }
            mandateReview = value
        }
    }
    public func signMandate() async {
        guard let review = mandateReview, session != nil else { return }
        await run {
            let started = generation; mandateReview = nil
            let response = try await passkeys.authorise(review.ceremony, kind: .statement)
            try Task.checkCancellation()
            guard started == generation, session != nil else { return }
            do {
                try await service.submitMandate(review, assertion: response)
                guard started == generation, session != nil else { return }
                mandates.removeAll { $0.id == review.mandate.id }; mandateNotice = L("Your limits are signed and in effect.")
            } catch {
                mandateNotice = L("We could not confirm the result. Refresh before doing anything else, and do not sign again.")
                // This is not enrolment; do not suggest replacing a passkey.
                notice = L("We could not confirm your signature. Check your limits before trying again.")
            }
        }
    }

    public func refreshDials() async {
        guard session != nil else { return }
        await run {
            do {
                let started = generation
                async let effective = service.effectiveMandates()
                async let changes = service.mandateChanges()
                let (current, pending) = try await (effective, changes)
                guard started == generation, session != nil else { return }
                effectiveMandates = current; mandateChanges = pending; preparedMandateChange = nil
                dialsNotice = ""
            } catch { dialsNotice = dialsMessage(error); throw error }
        }
    }

    public func reviewMandateChange(_ mandate: MemberMandate) async {
        guard session != nil else { return }
        await run {
            do {
                let started = generation; let prepared = try await service.prepareMandateChange(mandate)
                guard started == generation, session != nil else { return }
                preparedMandateChange = prepared; upsert(prepared.change)
                dialsNotice = ""
            } catch { dialsNotice = dialsMessage(error); throw error }
        }
    }

    public func reviewPendingMandateChange(_ id: String) async {
        guard session != nil else { return }
        await run {
            do {
                let started = generation; let prepared = try await service.prepareMandateSignature(id)
                guard started == generation, session != nil else { return }
                preparedMandateChange = prepared; upsert(prepared.change)
                dialsNotice = ""
            } catch { dialsNotice = dialsMessage(error); throw error }
        }
    }

    public func signPreparedMandateChange() async {
        guard let prepared = preparedMandateChange, session != nil else { return }
        await run {
            do {
                let started = generation
                let assertion = try await passkeys.authorise(prepared.ceremony, kind: .statement)
                try Task.checkCancellation()
                guard started == generation, session != nil else { return }
                preparedMandateChange = nil
                let result = try await service.submitMandateChange(prepared, assertion: assertion)
                guard started == generation, session != nil else { return }
                upsert(result)
                if result.state == "effective" {
                    effectiveMandates.removeAll { $0.id == result.mandate.id }
                    effectiveMandates.append(result.mandate)
                    effectiveMandates.sort { $0.id < $1.id }
                    dialsNotice = L("The change to your limits is now in effect.")
                } else {
                    let missing = result.requiredSigners.filter { !result.signedBy.contains($0) }
                    dialsNotice = L("Your signature was recorded. Signatures still needed: \(missing.count)")
                }
            } catch {
                if error as? MemberFailure == .uncertainVerification { preparedMandateChange = nil; dialsNotice = L("We could not confirm the result. Refresh your limits to see the change, and do not sign a new one yet.") }
                else { dialsNotice = dialsMessage(error) }
            }
        }
    }

    public func cancelMandateChange(_ id: String) async {
        guard session != nil else { return }
        await run {
            do {
                let result = try await service.cancelMandateChange(id)
                upsert(result); if preparedMandateChange?.change.id == id { preparedMandateChange = nil }
                dialsNotice = L("The change was cancelled. Your current limits are unchanged.")
            } catch { dialsNotice = dialsMessage(error); throw error }
        }
    }

    /// §14.3. Loads what would block deletion right now. Called when the deletion sheet
    /// opens, and again after a blocker is resolved elsewhere.
    public func refreshLeaveStatus() async {
        guard session != nil else { return }
        await run {
            let started = generation
            if confirmationJournal != nil {
                let clean = await finishPendingCleanup()
                guard started == generation, session != nil else { return }
                if !clean { leavePhase = .failed; leaveNotice = notice; return }
            }
            leavePhase = .checkingStatus; leaveBlockers = []; leaveNotice = ""
            let status = try await service.leaveStatus()
            guard started == generation, session != nil else { return }
            if status.blockers.isEmpty { leavePhase = .ready }
            else { leavePhase = .blocked; leaveBlockers = status.blockers }
        }
    }
    /// Retries device cleanup after the host has confirmed account deletion.
    public func retryPendingCleanup() async {
        guard session == nil else { return }
        await run { _ = await finishPendingCleanup() }
    }

    private func finishPendingCleanup() async -> Bool {
        do {
            let persisted = Result<String?, Error> {
                guard let cleanupJournal else { return nil }
                return try cleanupJournal.journal.pendingCleanup(environment: cleanupJournal.environment)
            }
            let confirmed = pendingCleanupInMemory
            let pending = try? persisted.get()
            if let pending {
                guard await eraseLocalAccount(household: pending) else { throw MemberFailure.storage }
                if pendingCleanupInMemory.map({ Data($0.utf8) == Data(pending.utf8) }) == true { pendingCleanupInMemory = nil }
            }
            if let pendingCleanupInMemory {
                persistConfirmedScope(household: pendingCleanupInMemory)
                guard await eraseLocalAccount(household: pendingCleanupInMemory) else { throw MemberFailure.storage }
                self.pendingCleanupInMemory = nil
            }
            if confirmed == nil { _ = try persisted.get() }
            return try await reconcileLeaveConfirmation()
        } catch {
            notice = L("This device still needs to remove saved data from a deleted account. Try again before signing in.")
            return false
        }
    }

    private func reconcileLeaveConfirmation() async throws -> Bool {
        guard let environment = cleanupJournal?.environment, let confirmationJournal else { return true }
        let records = try confirmationJournal.pendingLeaveConfirmations(environment: environment)
        let started = generation
        let service = self.service
        let outcomes = try await withThrowingTaskGroup(of: (MemberLeaveConfirmation, MemberLeaveOutcome).self) { group in
            for record in records {
                group.addTask {
                    do { return (record, try await service.leaveOutcome(record)) }
                    catch is MemberFailure { return (record, .unknown) }
                }
            }
            var results: [(MemberLeaveConfirmation, MemberLeaveOutcome)] = []
            for try await result in group { results.append(result) }
            return results
        }
        var seen: Set<Data> = []
        for (record, outcome) in outcomes where outcome == .committed && seen.insert(Data(record.household.utf8)).inserted {
            let household = record.household
            let matchesActive = session.map { Data($0.household.utf8) == Data(household.utf8) } ?? false
            let localCleanup = await completeConfirmedDeletion(household: household, result: nil,
                                                              showResult: matchesActive && started == generation)
            if !localCleanup {
                if session == nil {
                    notice = L("This device still needs to remove saved data from a deleted account. Try again before signing in.")
                }
                return false
            }
        }
        for (record, outcome) in outcomes where outcome == .refused {
            try confirmationJournal.forgetLeaveConfirmation(environment: environment, preparation: record.preparation)
        }
        return true
    }

    private func completeConfirmedDeletion(household: String, result: MemberLeft?, showResult: Bool) async -> Bool {
        if showResult {
            generation &+= 1
            session = nil
            proposals.setSession(nil)
        }
        let cleanupGeneration = generation
        pendingCleanupInMemory = household
        persistConfirmedScope(household: household)
        let cleaned = await eraseLocalAccount(household: household)
        if cleaned { pendingCleanupInMemory = nil }
        if showResult, generation == cleanupGeneration {
            leavePhase = .done
            leaveResult = result
            leaveNotice = cleaned
                ? L("The host deleted your account. This device is signed out.")
                : L("The host deleted your account. Some saved data on this device could not be removed.")
        }
        return cleaned
    }

    private func persistConfirmedScope(household: String) {
        if let cleanupJournal {
            do { try cleanupJournal.journal.recordCleanup(environment: cleanupJournal.environment, household: household) }
            catch { /* Keep the in-memory scope and attempt cleanup now. */ }
        }
    }

    private func eraseLocalAccount(household: String) async -> Bool {
        var complete = true
        do { try await service.forgetSavedSession(household: household) } catch { complete = false }
        do { try operations?.removeAll(household: household) } catch { complete = false }
        do { try recovery?.forget(household: household) } catch { complete = false }
        do { try await privateNode?.forget(household: household) } catch { complete = false }
        if complete, let cleanupJournal {
            do {
                if let confirmationJournal {
                    let records = try confirmationJournal.pendingLeaveConfirmations(environment: cleanupJournal.environment)
                    for record in records where Data(record.household.utf8) == Data(household.utf8) {
                        try confirmationJournal.forgetLeaveConfirmation(environment: cleanupJournal.environment, preparation: record.preparation)
                    }
                }
                try cleanupJournal.journal.completeCleanup(environment: cleanupJournal.environment, household: household)
            } catch { complete = false }
        }
        return complete
    }

    public func deleteAccount() async {
        guard session != nil, leavePhase == .ready else { return }
        await run {
            let started = generation
            if confirmAfterRestart {
                let clean = await finishPendingCleanup()
                guard started == generation, session != nil else { return }
                if !clean { leavePhase = .failed; leaveNotice = notice; return }
            }
            var submitted = false
            var confirmation: MemberLeaveConfirmation?
            leavePhase = .signing; leaveNotice = ""
            // No client-side refresh teardown: the server deletes the household's refresh
            // subscriptions with the account, and switching it off first left refresh off
            // whenever the deletion was cancelled or refused (refutation pass, 2026-09-22).
            do {
                let capability = confirmAfterRestart ? try MemberLeaveConfirmation.freshCapability() : nil
                let prepared = try await service.prepareLeave(confirmationDigest: capability.map(Canonical.challenge))
                try Task.checkCancellation()
                guard started == generation, session != nil else { return }
                let assertion = try await passkeys.authorise(prepared.ceremony, kind: .leave)
                try Task.checkCancellation()
                guard started == generation, session != nil else { return }
                if let capability {
                    guard let confirmationJournal, let environment = cleanupJournal?.environment,
                          case .array(let allowed) = prepared.ceremony.publicKey["allowCredentials"], allowed.count == 1,
                          case .object(let credential) = allowed[0], case .string(let id) = credential["id"],
                          id == assertion.id else { throw MemberFailure.scopeMismatch }
                    let record = MemberLeaveConfirmation(household: prepared.household, credential: id,
                                                         preparation: prepared.id, capability: capability)
                    try confirmationJournal.saveLeaveConfirmation(environment: environment, record: record)
                    confirmation = record
                }
                let result: MemberLeft
                submitted = true
                do { result = try await service.leave(prepared, assertion: assertion) }
                catch MemberLeaveError.localCleanupIncomplete(let confirmed) {
                    result = confirmed
                }
                _ = await completeConfirmedDeletion(household: result.household, result: result, showResult: started == generation)
            } catch {
                if case MemberLeaveError.blocked = error,
                   let confirmation, let environment = cleanupJournal?.environment {
                    try? confirmationJournal?.forgetLeaveConfirmation(environment: environment, preparation: confirmation.preparation)
                }
                guard started == generation, session != nil else { return }
                if let leaveError = error as? MemberLeaveError, case .blocked(let blockers) = leaveError {
                    leaveBlockers = blockers; leavePhase = .blocked
                    leaveNotice = L("Something is still in progress, so your account was not deleted. Finish the items below, then try again.")
                    return
                }
                switch error {
                case is CancellationError where !submitted, NativePasskeyFailure.cancelled where !submitted:
                    leavePhase = .ready
                    leaveNotice = L("Passkey cancelled. Your account was not deleted.")
                default:
                    leavePhase = .failed
                    leaveNotice = submitted
                        ? L("We could not confirm the deletion. Do not repeat it. Refresh the account status first.")
                        : L("Account deletion was not submitted. Refresh account status and try again.")
                    notice = leaveNotice
                }
            }
        }
    }
    /// A member's full export, offered before deletion so leaving costs nothing they cannot
    /// keep. Read-only; never itself a step of deletion.
    public func requestExport() async {
        guard session != nil else { return }
        await run {
            let started = generation; leaveExportNotice = ""
            let value = try await service.exportAccount()
            guard started == generation, session != nil else { return }
            leaveExport = value; leaveExportNotice = L("Your copy is ready to save.")
        }
    }

    private func upsert(_ change: MemberMandateChange) {
        mandateChanges.removeAll { $0.id == change.id }
        mandateChanges.append(change)
        mandateChanges.sort { $0.createdAt > $1.createdAt }
    }
    private func dialsMessage(_ error: Error) -> String {
        switch error {
        case MemberFailure.http(409): return L("Your limits changed, or another change is waiting. Refresh before editing again.")
        case MemberFailure.http(422): return L("This change was refused. Check the amounts, the end date, the time to undo and who must agree.")
        case MemberFailure.http(401), MemberFailure.expired: return L("Your sign-in expired. Sign in again before changing your limits.")
        case is CancellationError, NativePasskeyFailure.cancelled: return L("Signing cancelled. Your limits are unchanged.")
        default: return L("Your limits could not be refreshed. Nothing was changed.")
        }
    }

}
