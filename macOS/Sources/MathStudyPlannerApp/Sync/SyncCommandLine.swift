import Foundation

/// `--sync-once`: one sync cycle for tests, with an isolated data file and a password account
/// read from the environment (MATH_SYNC_TEST_EMAIL / MATH_SYNC_TEST_PASSWORD). Never uses the
/// Keychain and refuses to run on the user's real snapshot.
@MainActor
enum SyncCommandLine {
    static func runOnce(store: AppStore, isolatedDataFile: URL?) -> Bool {
        guard isolatedDataFile != nil else {
            print("sync-once: --data-file (ou MATH_STUDY_PLANNER_DATA_FILE) est obligatoire.")
            return false
        }
        let environment = ProcessInfo.processInfo.environment
        guard let email = environment["MATH_SYNC_TEST_EMAIL"], let password = environment["MATH_SYNC_TEST_PASSWORD"] else {
            print("sync-once: MATH_SYNC_TEST_EMAIL / MATH_SYNC_TEST_PASSWORD manquants.")
            return false
        }
        let engine = SyncEngine(store: store, useKeychain: false)
        var finished = false
        Task { @MainActor in
            await engine.signIn(email: email, password: password)
            finished = true
        }
        let deadline = Date().addingTimeInterval(60)
        while !finished && Date() < deadline {
            RunLoop.main.run(mode: .default, before: Date().addingTimeInterval(0.1))
        }
        print("sync-once: \(engine.status.label)")
        engine.lastSummary.forEach { print("  \($0)") }
        if case .synced = engine.status { return true }
        return false
    }
}
