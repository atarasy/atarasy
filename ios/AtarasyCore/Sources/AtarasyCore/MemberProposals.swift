import Foundation
import Combine

public protocol MemberProposalService: Sendable {
    func offers(presenter: String) async throws -> [MemberOfferSummary]
    func offerDetail(id: String) async throws -> MemberOfferDetail
    func review(detail: MemberOfferDetail) async throws -> MemberReview
}
public extension MemberProposalService {
    func review(detail: MemberOfferDetail) async throws -> MemberReview { throw MemberFailure.unavailable }
    func offerDetail(id: String) async throws -> MemberOfferDetail { throw MemberFailure.unavailable }
}
public struct MemberProposalSource: Identifiable, Sendable {
    public enum Status: Sendable { case loading, available, unavailable }
    public var id: String { Data(presenter.utf8).base64EncodedString() }
    public let presenter: String
    public internal(set) var status: Status
    public internal(set) var offers: [MemberOfferSummary]
    public internal(set) var verifiedAt: Int64?
}
private enum ProposalRead: Sendable {
    case success(Int, [MemberOfferSummary]), failed(Int), invalidSession
}
@MainActor public final class MemberProposals: ObservableObject {
    @Published public private(set) var sources: [MemberProposalSource] = []
    @Published public private(set) var loading = false
    @Published public private(set) var sessionIdentity: UUID?
    @Published public private(set) var detail: MemberOfferDetail?
    @Published public private(set) var detailLoading = false
    @Published public private(set) var detailUnavailable = false
    @Published public private(set) var review: MemberReview?
    @Published public private(set) var reviewLoading = false
    @Published public private(set) var reviewUnavailable = false
    @Published public private(set) var stale = false
    private var reviewGeneration: UInt64 = 0
    private var detailGeneration: UInt64 = 0
    public var incomplete: Bool { sources.contains { $0.status == .unavailable } }
    /// `04b` §1b.2 and clause 14. One order, made once over the union of every presenter's
    /// answer: newest arrival first, never grouped by presenter and never in the order the
    /// session lists presenters, which is the shape that sells position. Ties fall back to the
    /// offer id so two refreshes draw the same list.
    public func rows(binding: String) -> [MemberOfferSummary] {
        var seen = Set<Data>()
        return sources.flatMap(\.offers)
            .filter { $0.binding == binding && seen.insert(Data(($0.presenter + "\u{0}" + $0.id).utf8)).inserted }
            .sorted { a, b in
                if a.arrivedAt != b.arrivedAt { return a.arrivedAt > b.arrivedAt }
                return a.id.utf16.lexicographicallyPrecedes(b.id.utf16)
            }
    }
    /// Whether any configured source has answered at least once, so an empty union means empty.
    public var anySourceChecked: Bool { sources.contains { $0.verifiedAt != nil } }
    var onSessionUnavailable: (() -> Void)?
    private let service: any MemberProposalService
    private let now: () -> Int64
    private var session: MemberSessionInfo?
    private var generation: UInt64 = 0
    public init(service: any MemberProposalService, now: @escaping () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000) }) {
        self.service = service; self.now = now
    }
    public func setSession(_ session: MemberSessionInfo?) {
        generation &+= 1; self.session = session; sources = []; loading = false; stale = session != nil; clearDetail()
        sessionIdentity = session == nil ? nil : UUID()
    }
    private func invalidate() { setSession(nil); onSessionUnavailable?() }
    public func clearDetail() {
        reviewGeneration &+= 1; review = nil; reviewLoading = false; reviewUnavailable = false
        detailGeneration &+= 1; detail = nil; detailLoading = false; detailUnavailable = false
    }
    public func markStale() { guard session != nil else { return }; stale = true; clearDetail() }
    public func loadReview(_ selected: MemberOfferSummary) async {
        let expectedSelection = detailGeneration &+ 1
        await loadDetail(selected)
        guard detailGeneration == expectedSelection, let detail, let session, !Task.isCancelled else { return }
        let started = generation, selection = detailGeneration
        reviewGeneration &+= 1; let request = reviewGeneration
        reviewLoading = true; review = nil; reviewUnavailable = false
        defer { if reviewGeneration == request { reviewLoading = false } }
        do {
            let value = try await service.review(detail: detail)
            guard generation == started, detailGeneration == selection, reviewGeneration == request, !Task.isCancelled else { return }
            guard session.expiresAt > now() else { invalidate(); return }
            review = value
        } catch {
            guard generation == started, detailGeneration == selection, reviewGeneration == request else { return }
            if session.expiresAt <= now() || error as? MemberFailure == .http(401) || error as? MemberFailure == .expired { invalidate() }
            else if !Task.isCancelled { reviewUnavailable = true }
        }
    }
    public func checkExpiry() { if let session, session.expiresAt <= now() { invalidate() } }
    public func loadDetail(_ selected: MemberOfferSummary) async {
        clearDetail()
        guard let session else { return }
        guard session.expiresAt > now() else { invalidate(); return }
        guard Data(selected.household.utf8) == Data(session.household.utf8), session.presenters.contains(where: { Data($0.utf8) == Data(selected.presenter.utf8) }) else { detailUnavailable = true; return }
        let started = generation, selectedGeneration = detailGeneration
        detailLoading = true
        defer { if detailGeneration == selectedGeneration { detailLoading = false } }
        do {
            let value = try await service.offerDetail(id: selected.id)
            guard generation == started, detailGeneration == selectedGeneration, !Task.isCancelled else { return }
            guard session.expiresAt > now() else { invalidate(); return }
            guard Data(value.id.utf8) == Data(selected.id.utf8), Data(value.household.utf8) == Data(session.household.utf8), Data(value.presenter.utf8) == Data(selected.presenter.utf8), value.binding == selected.binding else { throw MemberFailure.scopeMismatch }
            detail = value
        } catch {
            guard generation == started, detailGeneration == selectedGeneration else { return }
            if error as? MemberFailure == .http(401) || error as? MemberFailure == .expired { invalidate() }
            else { detailUnavailable = true }
        }
    }
    public func refresh() async {
        guard !loading, let session else { return }
        guard session.expiresAt > now() else { invalidate(); return }
        generation &+= 1
        let started = generation
        let previous = Dictionary(uniqueKeysWithValues: sources.map { (Data($0.presenter.utf8), $0) })
        clearDetail()
        var seen = Set<Data>()
        let presenters = session.presenters.filter { seen.insert(Data($0.utf8)).inserted }
        let presenterKeys = presenters.map { Data($0.utf8) }
        sources = presenters.enumerated().map { index, presenter in
            MemberProposalSource(presenter: presenter, status: .loading, offers: [], verifiedAt: previous[presenterKeys[index]]?.verifiedAt)
        }
        loading = true
        defer { if generation == started { loading = false } }
        let service = self.service
        await withTaskGroup(of: ProposalRead.self) { group in
            func enqueue(_ index: Int) {
                let presenter = presenters[index]
                group.addTask {
                    do {
                        try Task.checkCancellation()
                        let rows = try await service.offers(presenter: presenter)
                        var ids = Set<Data>()
                        guard rows.allSatisfy({ Data($0.household.utf8) == Data(session.household.utf8) && Data($0.presenter.utf8) == Data(presenter.utf8) && !$0.id.isEmpty && ids.insert(Data($0.id.utf8)).inserted && ["digital", "physical"].contains($0.binding) && !$0.state.isEmpty }) else { return .failed(index) }
                        return .success(index, rows)
                    } catch MemberFailure.expired { return .invalidSession }
                    catch MemberFailure.http(401) { return .invalidSession }
                    catch { return .failed(index) }
                }
            }
            var next = min(4, presenters.count)
            for index in 0..<next { enqueue(index) }
            for await result in group {
                guard generation == started else { group.cancelAll(); continue }
                guard session.expiresAt > now() else { invalidate(); group.cancelAll(); continue }
                if Task.isCancelled {
                    // A cancelled refresh is incomplete, never a checked empty list.
                    for index in sources.indices where sources[index].status == .loading {
                        sources[index].offers = previous[presenterKeys[index]]?.offers ?? []
                        sources[index].verifiedAt = previous[presenterKeys[index]]?.verifiedAt
                        sources[index].status = .unavailable
                    }
                    group.cancelAll(); continue
                }
                switch result {
                case .success(let index, let rows): sources[index].offers = rows; sources[index].status = .available; sources[index].verifiedAt = now()
                case .failed(let index): sources[index].offers = previous[presenterKeys[index]]?.offers ?? []; sources[index].verifiedAt = previous[presenterKeys[index]]?.verifiedAt; sources[index].status = .unavailable
                case .invalidSession: invalidate(); group.cancelAll(); continue
                }
                if next < presenters.count { enqueue(next); next += 1 }
            }
        }
        if generation == started { stale = sources.contains { $0.status != .available } }
    }
}
