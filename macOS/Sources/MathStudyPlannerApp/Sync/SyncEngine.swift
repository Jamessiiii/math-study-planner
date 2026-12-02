import AppKit
import Combine
import Foundation

/// Orchestrates the cloud sync of the Mac app (docs/MAC-SYNC.md).
/// Signed out or offline, the app behaves exactly as before.
@MainActor
final class SyncEngine: ObservableObject {
    enum Status: Equatable {
        case signedOut
        case syncing
        case synced(Date)
        case offline
        case error(String)

        var label: String {
            switch self {
            case .signedOut: "Non connecté"
            case .syncing: "Synchronisation…"
            case let .synced(date): "Synchronisé · \(date.formatted(date: .omitted, time: .shortened))"
            case .offline: "Hors ligne"
            case let .error(message): "Erreur : \(message)"
            }
        }
    }

    @Published private(set) var status: Status = .signedOut
    @Published private(set) var account: String?
    @Published private(set) var lastSummary: [String] = []

    private let store: AppStore
    private let useKeychain: Bool
    private var session: FirebaseSession?
    private var running = false
    private var pending = false
    private var timer: Timer?
    private var cancellables: Set<AnyCancellable> = []
    private var lastAppliedRevision: UInt64 = 0
    private var started = false

    static let pollInterval: TimeInterval = 30

    init(store: AppStore, useKeychain: Bool = true) {
        self.store = store
        self.useKeychain = useKeychain
        if useKeychain, let saved = SyncKeychain.load() {
            session = saved
            account = saved.email ?? saved.uid
        }
    }

    var isSignedIn: Bool { session != nil }

    var shadowURL: URL {
        store.dataFileURL.deletingPathExtension().appendingPathExtension("sync.json")
    }

    // MARK: Lifecycle

    func start() {
        guard !started else { return }
        started = true
        store.$revision
            .dropFirst()
            .debounce(for: .seconds(2), scheduler: RunLoop.main)
            .sink { [weak self] revision in
                guard let self, revision != self.lastAppliedRevision else { return }
                Task { await self.syncNow() }
            }
            .store(in: &cancellables)
        NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)
            .sink { [weak self] _ in Task { await self?.syncNow() } }
            .store(in: &cancellables)
        timer = Timer.scheduledTimer(withTimeInterval: Self.pollInterval, repeats: true) { [weak self] _ in
            Task { @MainActor in
                guard let self, NSApplication.shared.isActive else { return }
                await self.syncNow()
            }
        }
        if session != nil { Task { await syncNow() } }
    }

    // MARK: Account

    func signInWithGoogle() async {
        guard let client = GoogleDesktopAuth.loadClient() else {
            status = .error("client OAuth introuvable (oauth-client.json)")
            return
        }
        do {
            status = .syncing
            let idToken = try await GoogleDesktopAuth.signIn(client: client)
            await adopt(try await FirebaseAuthREST.signIn(googleIDToken: idToken))
        } catch {
            status = .error(error.localizedDescription)
        }
    }

    func signIn(email: String, password: String) async {
        do {
            status = .syncing
            await adopt(try await FirebaseAuthREST.signIn(email: email, password: password))
        } catch {
            status = .error(error.localizedDescription)
        }
    }

    private func adopt(_ newSession: FirebaseSession) async {
        session = newSession
        account = newSession.email ?? newSession.uid
        if useKeychain { SyncKeychain.save(newSession) }
        await syncNow()
    }

    func signOut() {
        session = nil
        account = nil
        if useKeychain { SyncKeychain.delete() }
        status = .signedOut
    }

    // MARK: Sync cycle

    @discardableResult
    func syncNow(now: Date = Date()) async -> Bool {
        guard var current = session else {
            status = .signedOut
            return false
        }
        if running {
            pending = true
            return false
        }
        running = true
        status = .syncing
        defer {
            running = false
            if pending {
                pending = false
                Task { await self.syncNow() }
            }
        }
        do {
            let refreshed = try await FirebaseAuthREST.refreshed(current)
            if refreshed.refreshToken != current.refreshToken, useKeychain { SyncKeychain.save(refreshed) }
            current = refreshed
            session = refreshed
            guard let token = refreshed.idToken else { throw SyncError(message: "jeton absent") }

            var shadow = loadShadow()
            if shadow == nil || shadow?.uid != refreshed.uid {
                try backupBeforeFirstSync()
                shadow = SyncShadow(uid: refreshed.uid, firstSyncAt: now)
            }
            guard var shadow else { return false }

            for _ in 0..<3 {
                let snapshot = try await FirestoreREST.read(uid: refreshed.uid, token: token)
                let plan = SyncPlanner.plan(state: store.syncState(), snapshot: snapshot, shadow: shadow, now: now)
                if plan.state != store.syncState() {
                    guard store.applySyncState(plan.state) else { throw SyncError(message: "sauvegarde locale impossible") }
                    lastAppliedRevision = store.revision
                }
                do {
                    try await FirestoreREST.commit(uid: refreshed.uid, token: token, snapshot: snapshot, changes: plan.changes)
                } catch let error as SyncError where error.message == SyncError.conflict.message {
                    shadow.idMap = plan.idMap
                    continue
                }
                let effective = SyncPlanner.applying(plan.changes, to: snapshot)
                shadow.idMap = plan.idMap
                shadow.pairs = SyncPlanner.refreshedPairs(state: store.syncState(), snapshot: effective, idMap: plan.idMap, now: now)
                shadow.lastSyncAt = now
                try saveShadow(shadow)
                lastSummary = plan.summary
                status = .synced(now)
                return true
            }
            throw SyncError(message: "conflits répétés, nouvel essai plus tard")
        } catch let error as URLError {
            status = [.notConnectedToInternet, .networkConnectionLost, .timedOut, .cannotFindHost].contains(error.code)
                ? .offline : .error(error.localizedDescription)
            return false
        } catch {
            status = .error(error.localizedDescription)
            return false
        }
    }

    // MARK: Files

    private func loadShadow() -> SyncShadow? {
        guard let data = try? Data(contentsOf: shadowURL) else { return nil }
        return try? JSONDecoder().decode(SyncShadow.self, from: data)
    }

    private func saveShadow(_ shadow: SyncShadow) throws {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        try encoder.encode(shadow).write(to: shadowURL, options: .atomic)
    }

    /// Timestamped copy of planner.json before the first merge with an account (never overwritten).
    private func backupBeforeFirstSync() throws {
        let source = store.dataFileURL
        guard FileManager.default.fileExists(atPath: source.path) else { return }
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "yyyyMMdd-HHmmss"
        let target = source.deletingPathExtension()
            .appendingPathExtension("backup-\(formatter.string(from: Date())).json")
        if !FileManager.default.fileExists(atPath: target.path) {
            try FileManager.default.copyItem(at: source, to: target)
        }
    }
}
