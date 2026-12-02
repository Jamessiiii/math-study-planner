import Foundation

/// Last synced projections of one cloud entry, on both sides (three-way merge baseline).
struct ShadowPair: Codable, Equatable {
    var local: String?
    var remote: String?
}

/// Persistent sync state, stored next to planner.json (planner.sync.json). No secrets.
struct SyncShadow: Codable, Equatable {
    var version = 1
    var uid: String
    var firstSyncAt: Date?
    var lastSyncAt: Date?
    var pairs: [String: ShadowPair] = [:]
    /// "activity/<key>" or "history/<key>" → UUID of the Mac StudyActivity created from it.
    var idMap: [String: String] = [:]
}

struct SyncPlanResult {
    var state: SyncableState
    var changes: [CloudChange]
    var idMap: [String: String]
    var summary: [String]
}

/// Pure planning of one sync cycle (no network). See docs/MAC-SYNC.md.
enum SyncPlanner {
    enum Decision: Equatable { case none, push, apply }
    enum FirstRule { case remoteWins, union, newest(local: Int, remote: Int) }

    static func decide(local: String?, remote: String?, shadow: ShadowPair?, first: FirstRule) -> Decision {
        if local == remote { return .none }
        guard let shadow else {
            switch first {
            case .remoteWins: return remote != nil ? .apply : .push
            case .union:
                if remote == nil { return .push }
                if local == nil { return .apply }
                return .none
            case let .newest(localTime, remoteTime):
                if remote == nil { return .push }
                if local == nil { return .apply }
                return localTime >= remoteTime ? .push : .apply
            }
        }
        let localChanged = local != shadow.local
        let remoteChanged = remote != shadow.remote
        switch (localChanged, remoteChanged) {
        case (true, false): return .push
        case (false, true): return .apply
        case (true, true): return local != nil ? .push : .apply
        default: return .none
        }
    }

    // MARK: Projections shared by the planner and the shadow refresh

    static func templates(state: SyncableState, snapshot: CloudSnapshot) -> [WeekKind: [MacSyncMapping.DayProjection]] {
        var result: [WeekKind: [MacSyncMapping.DayProjection]] = [:]
        for kind in WeekKind.allCases {
            let key = kind == .a ? "weekA" : "weekB"
            if let remote = snapshot[.settings].live(key) {
                result[kind] = MacSyncMapping.cloudDays(remote)
            } else if let plan = state.weekPlans.first(where: { $0.id == kind.rawValue }) {
                result[kind] = MacSyncMapping.macDays(plan)
            }
        }
        return result
    }

    static func liveOverrides(_ snapshot: CloudSnapshot) -> [String: JSONValue] {
        snapshot[.overrides].entries.compactMapValues { $0.d ? nil : $0.v }
    }

    /// Full cloud JSON of the week the PWA shows for `monday` (used as the overlay base).
    static func resolvedCloudValue(monday: Date, snapshot: CloudSnapshot, overrides: [String: JSONValue], state: SyncableState, currentMonday: Date) -> JSONValue {
        if let override = overrides[SyncDates.dayKey(monday)] { return override }
        let kind = WeekCycle.kind(for: monday)
        if monday > currentMonday, let previous = WeekCycle.calendar.date(byAdding: .day, value: -14, to: monday) {
            var value = resolvedCloudValue(monday: previous, snapshot: snapshot, overrides: overrides, state: state, currentMonday: currentMonday)
            if case var .object(fields) = value {
                fields["label"] = .string("Semaine \(kind.rawValue)")
                value = .object(fields)
            }
            return value
        }
        if let template = snapshot[.settings].live(kind == .a ? "weekA" : "weekB") { return template }
        let plan = state.weekPlans.first { $0.id == kind.rawValue }
        return MacSyncMapping.overlayWeekDays(base: nil, days: plan.map(MacSyncMapping.macDays) ?? [], defaultLabel: "Semaine \(kind.rawValue)")
    }

    static func historyKey(for activity: StudyActivity, idMap: [String: String]) -> String {
        let uuid = activity.id.uuidString
        return idMap.first { $0.key.hasPrefix("history/") && $0.value == uuid }.map { String($0.key.dropFirst("history/".count)) }
            ?? "mac-\(uuid.lowercased())"
    }

    /// Every (doc/key) the Mac tracks, with its local and remote projections.
    static func projections(state: SyncableState, snapshot: CloudSnapshot, idMap: [String: String], now: Date) -> [String: (local: JSONValue?, remote: JSONValue?)] {
        var result: [String: (local: JSONValue?, remote: JSONValue?)] = [:]
        // Templates
        for kind in WeekKind.allCases {
            let key = kind == .a ? "weekA" : "weekB"
            let local = state.weekPlans.first { $0.id == kind.rawValue }.map { MacSyncMapping.projectTemplate(MacSyncMapping.macDays($0)) }
            let remote = snapshot[.settings].live(key).map { MacSyncMapping.projectTemplate(MacSyncMapping.cloudDays($0)) }
            result["settings/\(key)"] = (local, remote)
        }
        // Chapters
        for chapter in state.chapters {
            result["progress/\(chapter.id)"] = (MacSyncMapping.projectChapter(chapter), snapshot[.progress].live(chapter.id).map(MacSyncMapping.projectProgress))
        }
        // History
        for activity in state.activities where activity.kind == .chapterStatus || activity.kind == .review {
            let key = historyKey(for: activity, idMap: idMap)
            result["history/\(key)"] = (
                MacSyncMapping.projectHistory(type: activity.kind == .review ? "review" : "status", topicID: activity.chapterID, createdAt: activity.occurredAt),
                snapshot[.history].live(key).flatMap(MacSyncMapping.projectRemoteHistory)
            )
        }
        for (key, entry) in snapshot[.history].entries where !entry.d && result["history/\(key)"] == nil {
            if let remote = MacSyncMapping.projectRemoteHistory(entry.v) { result["history/\(key)"] = (nil, remote) }
        }
        // Activity
        for session in state.sessions where session.isWorked {
            let key = MacSyncMapping.sessionKey(of: session)
            result["activity/\(key)"] = (
                MacSyncMapping.projectActivity(minutes: session.workedMinutes, domainID: session.domainRawValue, topicID: session.chapterID),
                nil
            )
        }
        for (mapKey, uuid) in idMap where mapKey.hasPrefix("activity/") {
            if let activity = state.activities.first(where: { $0.id.uuidString == uuid }) {
                result[mapKey] = (MacSyncMapping.projectActivity(minutes: activity.minutes, domainID: activity.domainRawValue, topicID: activity.chapterID), nil)
            }
        }
        for (key, entry) in snapshot[.activity].entries where !entry.d {
            let mapKey = "activity/\(key)"
            result[mapKey] = (result[mapKey]?.local, MacSyncMapping.projectRemoteActivity(entry.v))
        }
        // Dated weeks
        let templates = templates(state: state, snapshot: snapshot)
        let overrides = liveOverrides(snapshot)
        let currentMonday = WeekCycle.monday(containing: now)
        for monday in MacSyncMapping.horizonMondays(now: now) {
            let kind = WeekCycle.kind(for: monday)
            let remoteDays = MacSyncMapping.resolvedCloudDays(monday: monday, overrides: overrides, templates: templates, currentMonday: currentMonday)
            let localDays = MacSyncMapping.macDatedDays(monday: monday, sessions: state.sessions, templateDays: templates[kind] ?? [])
            result["overrides/\(SyncDates.dayKey(monday))"] = (MacSyncMapping.projectDatedWeek(localDays), MacSyncMapping.projectDatedWeek(remoteDays))
        }
        return result
    }

    // MARK: Plan

    static func plan(state input: SyncableState, snapshot: CloudSnapshot, shadow: SyncShadow, now: Date) -> SyncPlanResult {
        var state = input
        var changes: [CloudChange] = []
        var idMap = shadow.idMap
        var summary: [String] = []
        var effective = snapshot
        func record(_ doc: SyncDoc, _ key: String, _ value: JSONValue?) {
            changes.append(CloudChange(doc: doc, key: key, value: value))
            var document = effective.docs[doc] ?? RemoteDocument()
            document.entries[key] = RemoteEntry(v: value ?? .null, t: (document.entries[key]?.t ?? 0) + 1, d: value == nil)
            effective.docs[doc] = document
        }

        // 1. Week templates — the cloud (phone) wins on first sync.
        for kind in WeekKind.allCases {
            let key = kind == .a ? "weekA" : "weekB"
            guard let planIndex = state.weekPlans.firstIndex(where: { $0.id == kind.rawValue }) else { continue }
            let macDays = MacSyncMapping.macDays(state.weekPlans[planIndex])
            let remoteValue = snapshot[.settings].live(key)
            let decision = decide(
                local: MacSyncMapping.projectTemplate(macDays).canonical,
                remote: remoteValue.map { MacSyncMapping.projectTemplate(MacSyncMapping.cloudDays($0)).canonical },
                shadow: shadow.pairs["settings/\(key)"],
                first: .remoteWins
            )
            if decision == .push {
                record(.settings, key, MacSyncMapping.overlayWeekDays(base: remoteValue, days: macDays, defaultLabel: "Semaine \(kind.rawValue)"))
                summary.append("↑ semaine type \(kind.rawValue)")
            } else if decision == .apply, let remoteValue {
                state.weekPlans[planIndex] = MacSyncMapping.weekPlan(
                    id: kind.rawValue, label: "Semaine \(kind.rawValue)",
                    from: MacSyncMapping.cloudDays(remoteValue), existing: state.weekPlans[planIndex]
                )
                summary.append("↓ semaine type \(kind.rawValue)")
            }
        }

        // 2. Chapters — newest updatedAt wins on first sync.
        for index in state.chapters.indices {
            let chapter = state.chapters[index]
            let entry = snapshot[.progress].entries[chapter.id]
            let remoteValue = snapshot[.progress].live(chapter.id)
            let decision = decide(
                local: MacSyncMapping.projectChapter(chapter).canonical,
                remote: remoteValue.map { MacSyncMapping.projectProgress($0).canonical },
                shadow: shadow.pairs["progress/\(chapter.id)"],
                first: .newest(local: SyncDates.millis(chapter.updatedAt), remote: entry?.t ?? 0)
            )
            if decision == .push {
                record(.progress, chapter.id, MacSyncMapping.overlayProgress(base: remoteValue, chapter: chapter))
                summary.append("↑ chapitre \(chapter.id)")
            } else if decision == .apply, let remoteValue {
                MacSyncMapping.applyProgress(remoteValue, to: &state.chapters[index])
                summary.append("↓ chapitre \(chapter.id)")
            }
        }

        // 3. History — union.
        let titles = Dictionary(uniqueKeysWithValues: state.chapters.map { ($0.id, $0.title) })
        for activity in state.activities where activity.kind == .chapterStatus || activity.kind == .review {
            let key = historyKey(for: activity, idMap: idMap)
            let local = MacSyncMapping.projectHistory(type: activity.kind == .review ? "review" : "status", topicID: activity.chapterID, createdAt: activity.occurredAt)
            let remote = snapshot[.history].live(key).flatMap(MacSyncMapping.projectRemoteHistory)
            if decide(local: local.canonical, remote: remote?.canonical, shadow: shadow.pairs["history/\(key)"], first: .union) == .push {
                record(.history, key, MacSyncMapping.overlayHistory(base: snapshot[.history].live(key), key: key, activity: activity, title: activity.chapterID.flatMap { titles[$0] }))
                summary.append("↑ historique \(key)")
            }
        }
        for (key, entry) in snapshot[.history].entries where !entry.d && idMap["history/\(key)"] == nil && !key.hasPrefix("mac-") {
            guard let remote = MacSyncMapping.projectRemoteHistory(entry.v), shadow.pairs["history/\(key)"] == nil else { continue }
            _ = remote
            let chapterID = entry.v["topicId"]?.stringValue
            let domain = entry.v["domainId"]?.stringValue.flatMap { $0.isEmpty ? nil : $0 }
                ?? state.chapters.first { $0.id == chapterID }?.domainRawValue ?? StudyDomainKind.maths.rawValue
            let activity = StudyActivity(
                kind: entry.v["type"]?.stringValue == "review" ? .review : .chapterStatus,
                domainRawValue: domain,
                chapterID: chapterID.flatMap { $0.isEmpty ? nil : $0 },
                occurredAt: SyncDates.date(entry.v["createdAt"]) ?? now,
                minutes: 0
            )
            state.activities.append(activity)
            idMap["history/\(key)"] = activity.id.uuidString
            summary.append("↓ historique \(key)")
        }

        // 4. Worked sessions (activity).
        var activityKeys = Set(snapshot[.activity].entries.keys)
        activityKeys.formUnion(state.sessions.filter(\.isWorked).map(MacSyncMapping.sessionKey(of:)))
        activityKeys.formUnion(idMap.keys.filter { $0.hasPrefix("activity/") }.map { String($0.dropFirst("activity/".count)) })
        activityKeys.formUnion(shadow.pairs.keys.filter { $0.hasPrefix("activity/") }.map { String($0.dropFirst("activity/".count)) })
        for key in activityKeys.sorted() {
            let sessionIndex = state.sessions.firstIndex { MacSyncMapping.sessionKey(of: $0) == key }
            let mappedID = idMap["activity/\(key)"]
            let freeIndex = mappedID.flatMap { id in state.activities.firstIndex { $0.id.uuidString == id } }
            let local: JSONValue? = {
                if let sessionIndex, state.sessions[sessionIndex].isWorked {
                    let session = state.sessions[sessionIndex]
                    return MacSyncMapping.projectActivity(minutes: session.workedMinutes, domainID: session.domainRawValue, topicID: session.chapterID)
                }
                if let freeIndex {
                    let activity = state.activities[freeIndex]
                    return MacSyncMapping.projectActivity(minutes: activity.minutes, domainID: activity.domainRawValue, topicID: activity.chapterID)
                }
                return nil
            }()
            let entry = snapshot[.activity].entries[key]
            let remoteValue = snapshot[.activity].live(key)
            let localTime = sessionIndex.flatMap { index in
                state.activities.first { MacSyncMapping.isWorkedActivity($0) && $0.sessionID == state.sessions[index].id }
            }.map { SyncDates.millis($0.occurredAt) } ?? 0
            let decision = decide(
                local: local?.canonical,
                remote: remoteValue.map { MacSyncMapping.projectRemoteActivity($0).canonical },
                shadow: shadow.pairs["activity/\(key)"],
                first: .newest(local: localTime, remote: entry?.t ?? 0)
            )
            switch decision {
            case .push:
                if local != nil {
                    let session = sessionIndex.map { state.sessions[$0] }
                    let activity = freeIndex.map { state.activities[$0] }
                        ?? session.flatMap { s in state.activities.first { MacSyncMapping.isWorkedActivity($0) && $0.sessionID == s.id } }
                    record(.activity, key, MacSyncMapping.overlayActivity(base: remoteValue, key: key, session: session, activity: activity))
                    summary.append("↑ séance travaillée \(key)")
                } else if remoteValue != nil, sessionIndex != nil || mappedID != nil {
                    record(.activity, key, nil)
                    summary.append("↑ séance non travaillée \(key)")
                }
            case .apply:
                if let remoteValue {
                    let minutes = max(0, remoteValue["minutes"]?.intValue ?? 0)
                    let occurred = SyncDates.date(remoteValue["createdAt"]) ?? now
                    if let sessionIndex {
                        state.sessions[sessionIndex].isWorked = true
                        state.sessions[sessionIndex].workedMinutes = minutes
                        if let topic = remoteValue["topicId"]?.stringValue, !topic.isEmpty { state.sessions[sessionIndex].chapterID = topic }
                        MacSyncMapping.reconcileWorkedActivity(for: state.sessions[sessionIndex], in: &state, occurredAt: occurred)
                    } else if let freeIndex {
                        state.activities[freeIndex].minutes = minutes
                    } else {
                        let topic = remoteValue["topicId"]?.stringValue
                        let activity = StudyActivity(
                            kind: .sessionWorked,
                            domainRawValue: remoteValue["domainId"]?.stringValue.flatMap { $0.isEmpty ? nil : $0 } ?? StudyDomainKind.maths.rawValue,
                            chapterID: topic.flatMap { $0.isEmpty ? nil : $0 },
                            sessionID: nil,
                            occurredAt: occurred,
                            minutes: minutes
                        )
                        state.activities.append(activity)
                        idMap["activity/\(key)"] = activity.id.uuidString
                    }
                    summary.append("↓ séance travaillée \(key)")
                } else {
                    if let sessionIndex {
                        state.sessions[sessionIndex].isWorked = false
                        state.sessions[sessionIndex].workedMinutes = 0
                        MacSyncMapping.reconcileWorkedActivity(for: state.sessions[sessionIndex], in: &state, occurredAt: now)
                    } else if let freeIndex {
                        state.activities.remove(at: freeIndex)
                        idMap["activity/\(key)"] = nil
                    }
                    summary.append("↓ séance retirée \(key)")
                }
            case .none:
                break
            }
        }

        // 5. Dated weeks of the horizon (after templates, sequentially for inheritance).
        let currentMonday = WeekCycle.monday(containing: now)
        for monday in MacSyncMapping.horizonMondays(now: now) {
            let key = SyncDates.dayKey(monday)
            let kind = WeekCycle.kind(for: monday)
            let templates = templates(state: state, snapshot: effective)
            let overrides = liveOverrides(effective)
            let remoteDays = MacSyncMapping.resolvedCloudDays(monday: monday, overrides: overrides, templates: templates, currentMonday: currentMonday)
            let localDays = MacSyncMapping.macDatedDays(monday: monday, sessions: state.sessions, templateDays: templates[kind] ?? [])
            let decision = decide(
                local: MacSyncMapping.projectDatedWeek(localDays).canonical,
                remote: MacSyncMapping.projectDatedWeek(remoteDays).canonical,
                shadow: shadow.pairs["overrides/\(key)"],
                first: .remoteWins
            )
            if decision == .push {
                let base = resolvedCloudValue(monday: monday, snapshot: effective, overrides: overrides, state: state, currentMonday: currentMonday)
                var value = MacSyncMapping.overlayWeekDays(base: base, days: localDays, defaultLabel: "Semaine \(kind.rawValue)")
                if case var .object(fields) = value {
                    fields["weekKey"] = .string(kind.rawValue)
                    value = .object(fields)
                }
                record(.overrides, key, value)
                summary.append("↑ semaine du \(key)")
            } else if decision == .apply {
                MacSyncMapping.applyDatedWeek(remoteDays, monday: monday, to: &state, now: now)
                summary.append("↓ semaine du \(key)")
            }
        }

        return SyncPlanResult(state: state, changes: changes, idMap: idMap, summary: summary)
    }

    /// Snapshot as it will be once `changes` are committed (used to refresh the shadow).
    static func applying(_ changes: [CloudChange], to snapshot: CloudSnapshot) -> CloudSnapshot {
        var result = snapshot
        for change in changes {
            var document = result.docs[change.doc] ?? RemoteDocument()
            document.exists = true
            document.entries[change.key] = RemoteEntry(v: change.value ?? .null, t: (document.entries[change.key]?.t ?? 0) + 1, d: change.value == nil)
            result.docs[change.doc] = document
        }
        return result
    }

    static func refreshedPairs(state: SyncableState, snapshot: CloudSnapshot, idMap: [String: String], now: Date) -> [String: ShadowPair] {
        projections(state: state, snapshot: snapshot, idMap: idMap, now: now).mapValues {
            ShadowPair(local: $0.local?.canonical, remote: $0.remote?.canonical)
        }
    }
}
