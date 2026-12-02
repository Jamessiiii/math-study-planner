import Foundation

/// Offline checks of the cloud sync mapping and merge (docs/MAC-SYNC.md).
@MainActor
enum SyncSelfChecks {
    struct Results {
        var codec = false
        var chapterRoundTrip = false
        var templateRoundTrip = false
        var decisions = false
        var firstSyncEmptyCloud = false
        var firstSyncCloudWins = false
        var idempotent = false
        var remoteWorked = false
        var localUnworkTombstone = false
        var localMoveOverride = false
        var preservesUnknownFields = false

        var all: [(String, Bool)] {
            [
                ("sync codec Firestore", codec), ("sync chapitre aller-retour", chapterRoundTrip),
                ("sync semaine type aller-retour", templateRoundTrip), ("sync décisions 3 voies", decisions),
                ("sync 1re fois cloud vide", firstSyncEmptyCloud), ("sync 1re fois cloud fait foi", firstSyncCloudWins),
                ("sync idempotence", idempotent), ("sync séance travaillée distante", remoteWorked),
                ("sync décochage → pierre tombale", localUnworkTombstone), ("sync déplacement → override", localMoveOverride),
                ("sync champs PWA conservés", preservesUnknownFields),
            ]
        }
    }

    static func run(directory: URL) -> Results {
        var results = Results()
        let now = Date()

        // Codec.
        let sample: JSONValue = .object(["a": 1, "b": .double(1.5), "c": "x", "d": .array([true, .null, .object(["e": .array([])])])])
        results.codec = JSONValue.fromFirestore(sample.firestoreValue) == sample
            && JSONValue.object(["b": 1, "a": .double(2)]).canonical == "{\"a\":2,\"b\":1}"
            && FirestoreREST.quote("l1-01") == "`l1-01`" && FirestoreREST.quote("weekA") == "weekA"

        let store = AppStore(fileURL: directory.appendingPathComponent("sync-check.json"))
        _ = store.ensurePlanningHorizon(from: now, weeksAhead: 2)
        let base = store.syncState()

        // Chapter round trip (done, then reopened).
        if var chapter = base.chapters.first {
            chapter.statusRawValue = ChapterStatus.done.rawValue
            chapter.mastery = 3
            chapter.completedAt = Date(timeIntervalSince1970: 1_790_000_000.123)
            chapter.lastReviewedAt = Date(timeIntervalSince1970: 1_790_000_100)
            let cloud = MacSyncMapping.overlayProgress(base: .object(["reviewCount": 2, "notes": "x"]), chapter: chapter)
            var copy = base.chapters[0]
            MacSyncMapping.applyProgress(cloud, to: &copy)
            var reopened = chapter
            reopened.statusRawValue = ChapterStatus.inProgress.rawValue
            let reopenedCloud = MacSyncMapping.overlayProgress(base: cloud, chapter: reopened)
            results.chapterRoundTrip = MacSyncMapping.projectProgress(cloud) == MacSyncMapping.projectChapter(chapter)
                && MacSyncMapping.projectChapter(copy) == MacSyncMapping.projectChapter(chapter)
                && cloud["status"] == "done" && cloud["completedAt"] != nil
                && reopenedCloud["status"] == "active" && reopenedCloud["completedAt"] == nil && reopenedCloud["lastCompletedAt"] != nil
                && MacSyncMapping.projectProgress(reopenedCloud)["completed"] != .null
        }

        // Template round trip, with a bike slot and a disabled day.
        if var plan = base.weekPlans.first(where: { $0.id == "A" }) {
            plan.days[0].sportSlots = [PlanningSlot(id: "bike-1", label: "Vélo", startMinutes: 1_140, endMinutes: 1_200, activityTypeRawValue: "bike")]
            plan.days[6].isEnabled = false
            let macDays = MacSyncMapping.macDays(plan)
            let cloud = MacSyncMapping.overlayWeekDays(base: nil, days: macDays, defaultLabel: "Semaine A")
            let back = MacSyncMapping.weekPlan(id: "A", label: "Semaine A", from: MacSyncMapping.cloudDays(cloud), existing: plan)
            results.templateRoundTrip = MacSyncMapping.projectTemplate(MacSyncMapping.cloudDays(cloud)) == MacSyncMapping.projectTemplate(macDays)
                && MacSyncMapping.projectTemplate(MacSyncMapping.macDays(back)) == MacSyncMapping.projectTemplate(macDays)
                && cloud["days"]?.arrayValue?.first?["sportSlots"]?.arrayValue?.first?["activityType"] == "bike"
        }

        // Three-way decisions.
        let pair = ShadowPair(local: "L0", remote: "R0")
        results.decisions = SyncPlanner.decide(local: "L1", remote: "R0", shadow: pair, first: .union) == .push
            && SyncPlanner.decide(local: "L0", remote: "R1", shadow: pair, first: .union) == .apply
            && SyncPlanner.decide(local: "L1", remote: "R1", shadow: pair, first: .union) == .push
            && SyncPlanner.decide(local: "L0", remote: "R0", shadow: pair, first: .union) == .none
            && SyncPlanner.decide(local: "X", remote: "X", shadow: nil, first: .remoteWins) == .none
            && SyncPlanner.decide(local: "L", remote: "R", shadow: nil, first: .remoteWins) == .apply
            && SyncPlanner.decide(local: "L", remote: nil, shadow: nil, first: .remoteWins) == .push
            && SyncPlanner.decide(local: "L", remote: "R", shadow: nil, first: .newest(local: 5, remote: 3)) == .push
            && SyncPlanner.decide(local: "L", remote: "R", shadow: nil, first: .newest(local: 2, remote: 3)) == .apply

        // First sync against an empty cloud: everything is pushed, nothing local changes.
        var shadow = SyncShadow(uid: "u")
        let empty = CloudSnapshot()
        let first = SyncPlanner.plan(state: base, snapshot: empty, shadow: shadow, now: now)
        let keys = Set(first.changes.map { "\($0.doc.rawValue)/\($0.key)" })
        results.firstSyncEmptyCloud = first.state == base
            && keys.contains("settings/weekA") && keys.contains("settings/weekB")
            && first.changes.filter { $0.doc == .progress }.count == base.chapters.count
            && !first.changes.contains { $0.doc == .overrides }

        // Idempotence: once committed, a second cycle changes nothing.
        let cloudAfter = SyncPlanner.applying(first.changes, to: empty)
        shadow.pairs = SyncPlanner.refreshedPairs(state: first.state, snapshot: cloudAfter, idMap: first.idMap, now: now)
        shadow.idMap = first.idMap
        let second = SyncPlanner.plan(state: first.state, snapshot: cloudAfter, shadow: shadow, now: now)
        results.idempotent = second.changes.isEmpty && second.state == first.state

        // First sync where the cloud already has another week A: the cloud wins, future sessions follow.
        var phoneWeek = MacSyncMapping.macDays(base.weekPlans.first { $0.id == "A" }!)
        for index in phoneWeek.indices where index < 5 {
            phoneWeek[index].enabled = true
            phoneWeek[index].domainID = "proba"
            phoneWeek[index].courses = [.init(id: "phone-\(index)", kind: .course, start: 600, end: 660, domainID: nil, label: "")]
            phoneWeek[index].activities = []
        }
        var phoneCloud = CloudSnapshot()
        phoneCloud.docs[.settings] = RemoteDocument(exists: true, updateTime: "t", entries: [
            "weekA": RemoteEntry(v: MacSyncMapping.overlayWeekDays(base: nil, days: phoneWeek, defaultLabel: "Semaine A"), t: 1, d: false),
            "weekB": RemoteEntry(v: MacSyncMapping.overlayWeekDays(base: nil, days: phoneWeek, defaultLabel: "Semaine B"), t: 1, d: false),
        ])
        let cloudWins = SyncPlanner.plan(state: base, snapshot: phoneCloud, shadow: SyncShadow(uid: "u"), now: now)
        let nextMonday = MacSyncMapping.horizonMondays(now: now)[1]
        let nextWeekSessions = cloudWins.state.sessions.filter {
            $0.startAt >= nextMonday && $0.startAt < nextMonday.addingTimeInterval(7 * 86_400)
        }
        results.firstSyncCloudWins = MacSyncMapping.projectTemplate(MacSyncMapping.macDays(cloudWins.state.weekPlans.first { $0.id == "A" }!))
                == MacSyncMapping.projectTemplate(phoneWeek)
            && !cloudWins.changes.contains { $0.doc == .settings }
            && nextWeekSessions.filter { $0.kind == .course }.allSatisfy { $0.domain == .proba && $0.generatedSlotID?.hasPrefix("phone-") == true }
            && nextWeekSessions.filter { $0.kind == .course }.count == 5

        // Remote worked session (from the PWA/MCP) → the matching Mac session becomes worked.
        var synced = shadow
        if let past = first.state.sessions.first(where: { $0.kind == .course && $0.endAt < now }) ?? first.state.sessions.first(where: { $0.kind == .course }) {
            let key = MacSyncMapping.sessionKey(of: past)
            var withWork = cloudAfter
            var activityDoc = withWork[.activity]
            activityDoc.exists = true
            activityDoc.entries[key] = RemoteEntry(v: .object(["sessionId": .string(key), "minutes": 75, "domainId": .string(past.domainRawValue), "topicId": "", "createdAt": .string(SyncDates.iso(now))]), t: 10, d: false)
            withWork.docs[.activity] = activityDoc
            let applied = SyncPlanner.plan(state: first.state, snapshot: withWork, shadow: synced, now: now)
            let session = applied.state.sessions.first { $0.id == past.id }
            results.remoteWorked = session?.isWorked == true && session?.workedMinutes == 75
                && applied.state.activities.contains { $0.sessionID == past.id && $0.minutes == 75 }
                && applied.changes.isEmpty

            // Then the Mac unchecks it → tombstone pushed.
            synced.pairs = SyncPlanner.refreshedPairs(state: applied.state, snapshot: withWork, idMap: applied.idMap, now: now)
            var unworked = applied.state
            if let index = unworked.sessions.firstIndex(where: { $0.id == past.id }) {
                unworked.sessions[index].isWorked = false
                unworked.sessions[index].workedMinutes = 0
                MacSyncMapping.reconcileWorkedActivity(for: unworked.sessions[index], in: &unworked, occurredAt: now)
            }
            let tomb = SyncPlanner.plan(state: unworked, snapshot: withWork, shadow: synced, now: now)
            results.localUnworkTombstone = tomb.changes.contains { $0.doc == .activity && $0.key == key && $0.value == nil }
        }

        // Mac moves a future session of next week → override pushed for that Monday only.
        var moved = first.state
        if let index = moved.sessions.firstIndex(where: { $0.kind == .course && $0.startAt >= nextMonday && $0.startAt < nextMonday.addingTimeInterval(7 * 86_400) }) {
            moved.sessions[index].startAt = moved.sessions[index].startAt.addingTimeInterval(-3_600)
            moved.sessions[index].endAt = moved.sessions[index].endAt.addingTimeInterval(-3_600)
            let movedPlan = SyncPlanner.plan(state: moved, snapshot: cloudAfter, shadow: shadow, now: now)
            let overrideKeys = movedPlan.changes.filter { $0.doc == .overrides }.map(\.key)
            let committed = SyncPlanner.applying(movedPlan.changes, to: cloudAfter)
            var nextShadow = shadow
            nextShadow.pairs = SyncPlanner.refreshedPairs(state: movedPlan.state, snapshot: committed, idMap: movedPlan.idMap, now: now)
            let again = SyncPlanner.plan(state: movedPlan.state, snapshot: committed, shadow: nextShadow, now: now)
            results.localMoveOverride = overrideKeys.contains(SyncDates.dayKey(nextMonday))
                && !movedPlan.changes.contains { $0.doc == .settings }
                && again.changes.isEmpty && again.state == movedPlan.state
        }

        // PWA-only fields survive a Mac write.
        if let chapter = base.chapters.first {
            var changed = chapter
            changed.mastery = 2
            let overlaid = MacSyncMapping.overlayProgress(base: .object(["notes": "garde-moi", "reviewCount": 4, "status": "todo"]), chapter: changed)
            results.preservesUnknownFields = overlaid["notes"] == "garde-moi" && overlaid["reviewCount"] == 4 && overlaid["mastery"] == 2
        }
        return results
    }
}
