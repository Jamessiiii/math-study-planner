import Foundation

/// Mutable view of the AppStore data that the cloud sync may read and change.
struct SyncableState: Equatable {
    var chapters: [StudyChapter]
    var sessions: [StudySession]
    var weekPlans: [WeekPlan]
    var activities: [StudyActivity]
    var activeSessionID: UUID?
    var materializedWeekKeys: Set<String> = []
}

/// Pure mapping between the Mac model (schema 6) and the cloud entries of docs/SYNC.md.
/// See docs/MAC-SYNC.md. Projections only contain what the Mac understands; overlays keep
/// every other field of the cloud value untouched.
enum MacSyncMapping {
    // MARK: Identifiers

    static func slotID(of session: StudySession) -> String {
        if let slot = session.generatedSlotID, !slot.isEmpty { return slot }
        return "mac-" + session.id.uuidString.prefix(8).lowercased()
    }

    static func dayID(of date: Date) -> String {
        let monday = WeekCycle.monday(containing: date)
        let offset = WeekCycle.calendar.dateComponents([.day], from: monday, to: WeekCycle.calendar.startOfDay(for: date)).day ?? 0
        return SyncDates.dayIDs[max(0, min(6, offset))]
    }

    static func sessionKey(of session: StudySession) -> String {
        "\(SyncDates.dayKey(session.startAt))-\(dayID(of: session.startAt))-\(slotID(of: session))"
    }

    static func cloudStatus(_ status: ChapterStatus) -> String {
        status == .inProgress ? "active" : status.rawValue
    }

    static func macStatus(_ value: String?) -> ChapterStatus {
        switch value {
        case "active": .inProgress
        case "done": .done
        case "review": .review
        default: .todo
        }
    }

    private static func isoString(_ value: JSONValue?) -> JSONValue {
        SyncDates.date(value).map { .string(SyncDates.iso($0)) } ?? .null
    }

    // MARK: Progress (chapters)

    static func projectChapter(_ chapter: StudyChapter) -> JSONValue {
        .object([
            "status": .string(cloudStatus(chapter.status)),
            "mastery": .int(chapter.mastery),
            "completed": chapter.completedAt.map { .string(SyncDates.iso($0)) } ?? .null,
            "reviewed": chapter.lastReviewedAt.map { .string(SyncDates.iso($0)) } ?? .null,
        ])
    }

    static func projectProgress(_ value: JSONValue) -> JSONValue {
        let completed = isoString(value["completedAt"]).isNull ? isoString(value["lastCompletedAt"]) : isoString(value["completedAt"])
        return .object([
            "status": .string(cloudStatus(macStatus(value["status"]?.stringValue))),
            "mastery": .int(max(0, min(4, value["mastery"]?.intValue ?? 0))),
            "completed": completed,
            "reviewed": isoString(value["lastReviewedAt"]),
        ])
    }

    static func overlayProgress(base: JSONValue?, chapter: StudyChapter) -> JSONValue {
        var fields = base?.objectValue ?? [:]
        let status = cloudStatus(chapter.status)
        fields["status"] = .string(status)
        fields["mastery"] = .int(chapter.mastery)
        fields["updatedAt"] = .string(SyncDates.iso(chapter.updatedAt))
        if let completed = chapter.completedAt.map({ JSONValue.string(SyncDates.iso($0)) }) {
            fields["lastCompletedAt"] = completed
            if status == "done" { fields["completedAt"] = completed } else { fields["completedAt"] = nil }
        } else {
            fields["completedAt"] = nil
        }
        fields["lastReviewedAt"] = chapter.lastReviewedAt.map { .string(SyncDates.iso($0)) }
        return .object(fields)
    }

    static func applyProgress(_ value: JSONValue, to chapter: inout StudyChapter) {
        chapter.statusRawValue = macStatus(value["status"]?.stringValue).rawValue
        chapter.mastery = max(0, min(4, value["mastery"]?.intValue ?? 0))
        chapter.completedAt = SyncDates.date(value["completedAt"]) ?? SyncDates.date(value["lastCompletedAt"])
        chapter.lastReviewedAt = SyncDates.date(value["lastReviewedAt"])
        if let updated = SyncDates.date(value["updatedAt"]), updated > chapter.updatedAt { chapter.updatedAt = updated }
    }

    // MARK: Activity (worked sessions)

    static func isWorkedActivity(_ activity: StudyActivity) -> Bool {
        activity.kind == .sessionWorked || activity.kind == .sportWorked
    }

    static func projectActivity(minutes: Int, domainID: String, topicID: String?) -> JSONValue {
        .object(["minutes": .int(minutes), "domainId": .string(domainID), "topicId": .string(topicID ?? "")])
    }

    static func projectRemoteActivity(_ value: JSONValue) -> JSONValue {
        projectActivity(
            minutes: value["minutes"]?.intValue ?? 0,
            domainID: value["domainId"]?.stringValue ?? "",
            topicID: value["topicId"]?.stringValue
        )
    }

    static func overlayActivity(base: JSONValue?, key: String, session: StudySession?, activity: StudyActivity?) -> JSONValue {
        var fields = base?.objectValue ?? [:]
        let occurred = activity?.occurredAt ?? session?.endAt ?? Date()
        if fields["id"] == nil { fields["id"] = .string("act-mac-\(SyncDates.millis(occurred))") }
        if fields["createdAt"] == nil { fields["createdAt"] = .string(SyncDates.iso(occurred)) }
        fields["sessionId"] = .string(key)
        fields["dateKey"] = .string(String(key.prefix(10)))
        if let session {
            fields["domainId"] = .string(session.domainRawValue)
            fields["topicId"] = .string(session.chapterID ?? "")
            fields["minutes"] = .int(session.workedMinutes)
            fields["start"] = .string(SyncDates.time(SyncDates.minutesOfDay(session.startAt)))
            fields["end"] = .string(SyncDates.time(SyncDates.minutesOfDay(session.endAt)))
        } else if let activity {
            fields["domainId"] = .string(activity.domainRawValue)
            fields["topicId"] = .string(activity.chapterID ?? "")
            fields["minutes"] = .int(activity.minutes)
        }
        return .object(fields)
    }

    // MARK: History (chapter status / review events)

    static func projectHistory(type: String, topicID: String?, createdAt: Date) -> JSONValue {
        .object(["type": .string(type), "topicId": .string(topicID ?? ""), "createdAt": .string(SyncDates.iso(createdAt))])
    }

    static func projectRemoteHistory(_ value: JSONValue) -> JSONValue? {
        guard let type = value["type"]?.stringValue, type == "status" || type == "review",
              let created = SyncDates.date(value["createdAt"]) else { return nil }
        return projectHistory(type: type, topicID: value["topicId"]?.stringValue, createdAt: created)
    }

    static func overlayHistory(base: JSONValue?, key: String, activity: StudyActivity, title: String?) -> JSONValue {
        var fields = base?.objectValue ?? [:]
        fields["id"] = .string(key)
        fields["type"] = .string(activity.kind == .review ? "review" : "status")
        fields["createdAt"] = .string(SyncDates.iso(activity.occurredAt))
        fields["topicId"] = .string(activity.chapterID ?? "")
        fields["domainId"] = .string(activity.domainRawValue)
        if fields["title"] == nil { fields["title"] = .string(title ?? "") }
        return .object(fields)
    }

    // MARK: Week templates (settings.weekA / weekB)

    struct DayProjection: Equatable {
        var id: String
        var enabled: Bool
        var domainID: String
        var courses: [Item]
        var activities: [Item]
    }

    struct Item: Equatable {
        var id: String
        var kind: SessionKind
        var start: Int
        var end: Int
        var domainID: String?
        var label: String
    }

    static func itemJSON(_ item: Item, includeDomain: Bool, includeLabel: Bool) -> JSONValue {
        var fields: [String: JSONValue] = [
            "id": .string(item.id), "start": .string(SyncDates.time(item.start)), "end": .string(SyncDates.time(item.end)),
        ]
        if item.kind != .course { fields["kind"] = .string(item.kind.rawValue) }
        if includeDomain, let domain = item.domainID { fields["domainId"] = .string(domain) }
        if includeLabel { fields["label"] = .string(item.label) }
        return .object(fields)
    }

    static func cloudDays(_ week: JSONValue?) -> [DayProjection] {
        let days = week?["days"]?.arrayValue ?? []
        return SyncDates.dayIDs.map { id in
            guard let day = days.first(where: { $0["id"]?.stringValue == id }) else {
                return DayProjection(id: id, enabled: false, domainID: "maths", courses: [], activities: [])
            }
            let domain = day["domainId"]?.stringValue ?? "maths"
            let rawCourses = day["slotsByDomain"]?[domain]?.arrayValue ?? day["slots"]?.arrayValue ?? []
            let courses = rawCourses.compactMap { slot -> Item? in
                guard let start = SyncDates.minutes(slot["start"]), let end = SyncDates.minutes(slot["end"]),
                      slot["type"]?.stringValue != "sport", slot["type"]?.stringValue != "bike" else { return nil }
                return Item(id: slot["id"]?.stringValue ?? "slot", kind: .course, start: start, end: end,
                            domainID: slot["domainId"]?.stringValue, label: slot["label"]?.stringValue ?? "")
            }.sorted { $0.start < $1.start }.prefix(4)
            let activities = (day["sportSlots"]?.arrayValue ?? []).compactMap { slot -> Item? in
                guard let start = SyncDates.minutes(slot["start"]), let end = SyncDates.minutes(slot["end"]) else { return nil }
                let label = slot["label"]?.stringValue ?? ""
                let folded = label.folding(options: .diacriticInsensitive, locale: nil).lowercased()
                let bike = slot["activityType"]?.stringValue == "bike" || slot["type"]?.stringValue == "bike" || folded.contains("velo")
                return Item(id: slot["id"]?.stringValue ?? "sport", kind: bike ? .bike : .sport, start: start, end: end,
                            domainID: nil, label: label.isEmpty ? (bike ? "Vélo" : "Sport") : label)
            }.sorted { $0.start < $1.start }
            return DayProjection(
                id: id,
                enabled: day["enabled"]?.boolValue ?? false,
                domainID: domain,
                courses: Array(courses),
                activities: activities
            )
        }
    }

    static func projectTemplate(_ days: [DayProjection]) -> JSONValue {
        .array(days.map { day in
            var fields: [String: JSONValue] = ["id": .string(day.id), "enabled": .bool(day.enabled)]
            if day.enabled { fields["domainId"] = .string(day.domainID) }
            fields["courses"] = .array(day.courses.map { itemJSON($0, includeDomain: false, includeLabel: false) })
            fields["activities"] = .array(day.activities.map { itemJSON($0, includeDomain: false, includeLabel: true) })
            return .object(fields)
        })
    }

    static func macDays(_ plan: WeekPlan) -> [DayProjection] {
        SyncDates.dayIDs.map { id in
            guard let day = plan.days.first(where: { $0.id == id }) else {
                return DayProjection(id: id, enabled: false, domainID: "maths", courses: [], activities: [])
            }
            return DayProjection(
                id: id,
                enabled: day.isEnabled,
                domainID: day.domainRawValue ?? "maths",
                courses: day.courseSlots.sorted { $0.startMinutes < $1.startMinutes }.map {
                    Item(id: $0.id, kind: .course, start: $0.startMinutes, end: $0.endMinutes, domainID: nil, label: $0.label)
                },
                activities: day.sportSlots.sorted { $0.startMinutes < $1.startMinutes }.map {
                    Item(id: $0.id, kind: $0.activityKind, start: $0.startMinutes, end: $0.endMinutes, domainID: nil, label: $0.label)
                }
            )
        }
    }

    static func periodLabel(_ start: Int) -> String {
        start >= 18 * 60 ? "Soir" : start >= 12 * 60 ? "Apres-midi" : "Matin"
    }

    static func overlayWeekDays(base: JSONValue?, days: [DayProjection], defaultLabel: String) -> JSONValue {
        var fields = base?.objectValue ?? ["label": .string(defaultLabel), "summary": ""]
        let baseDays = base?["days"]?.arrayValue ?? []
        let longLabels = ["Lundi", "Mardi", "Mercredi", "Jeudi", "Vendredi", "Samedi", "Dimanche"]
        let shortLabels = ["Lun", "Mar", "Mer", "Jeu", "Ven", "Sam", "Dim"]
        fields["days"] = .array(days.enumerated().map { index, day in
            var dayFields = baseDays.first(where: { $0["id"]?.stringValue == day.id })?.objectValue
                ?? ["id": .string(day.id), "label": .string(shortLabels[index]), "longLabel": .string(longLabels[index])]
            dayFields["enabled"] = .bool(day.enabled)
            let domain = day.enabled ? day.domainID : (dayFields["domainId"]?.stringValue ?? day.domainID)
            dayFields["domainId"] = .string(domain)
            let courses = JSONValue.array(day.courses.map { course in
                var slot: [String: JSONValue] = [
                    "id": .string(course.id),
                    "label": .string(course.label.isEmpty ? periodLabel(course.start) : course.label),
                    "start": .string(SyncDates.time(course.start)),
                    "end": .string(SyncDates.time(course.end)),
                ]
                if let courseDomain = course.domainID, courseDomain != domain { slot["domainId"] = .string(courseDomain) }
                return .object(slot)
            })
            var byDomain = dayFields["slotsByDomain"]?.objectValue ?? [:]
            byDomain[domain] = courses
            dayFields["slotsByDomain"] = .object(byDomain)
            dayFields["slots"] = courses
            dayFields["sportSlots"] = .array(day.activities.map { item in
                .object([
                    "id": .string(item.id),
                    "activityType": .string(item.kind == .bike ? "bike" : "sport"),
                    "label": .string(item.label.isEmpty ? (item.kind == .bike ? "Vélo" : "Sport") : item.label),
                    "start": .string(SyncDates.time(item.start)),
                    "end": .string(SyncDates.time(item.end)),
                ])
            })
            return .object(dayFields)
        })
        return .object(fields)
    }

    static func weekPlan(id: String, label: String, from days: [DayProjection], existing: WeekPlan?) -> WeekPlan {
        let longLabels = ["Lundi", "Mardi", "Mercredi", "Jeudi", "Vendredi", "Samedi", "Dimanche"]
        let shortLabels = ["Lun", "Mar", "Mer", "Jeu", "Ven", "Sam", "Dim"]
        return WeekPlan(id: id, label: existing?.label ?? label, days: days.enumerated().map { index, day in
            PlanningDay(
                id: day.id,
                label: shortLabels[index],
                longLabel: longLabels[index],
                domainRawValue: day.domainID,
                isEnabled: day.enabled,
                courseSlots: day.courses.map {
                    PlanningSlot(id: $0.id, label: $0.label.isEmpty ? periodLabel($0.start) : $0.label, startMinutes: $0.start, endMinutes: $0.end)
                },
                sportSlots: day.activities.map {
                    PlanningSlot(id: $0.id, label: $0.label, startMinutes: $0.start, endMinutes: $0.end,
                                 activityTypeRawValue: $0.kind == .bike ? "bike" : nil)
                }
            )
        })
    }

    // MARK: Dated weeks (overrides) — horizon of the current week + 2

    static func horizonMondays(now: Date, weeks: Int = 3) -> [Date] {
        let monday = WeekCycle.monday(containing: now)
        return (0..<weeks).compactMap { WeekCycle.calendar.date(byAdding: .day, value: 7 * $0, to: monday) }
    }

    /// Week shown by the PWA for `monday` (override → template → copy of the week two weeks earlier).
    static func resolvedCloudDays(monday: Date, overrides: [String: JSONValue], templates: [WeekKind: [DayProjection]], currentMonday: Date) -> [DayProjection] {
        let key = SyncDates.dayKey(monday)
        if let override = overrides[key] { return cloudDays(override) }
        let kind = WeekCycle.kind(for: monday)
        if monday <= currentMonday { return templates[kind] ?? [] }
        guard let previous = WeekCycle.calendar.date(byAdding: .day, value: -14, to: monday) else { return templates[kind] ?? [] }
        return resolvedCloudDays(monday: previous, overrides: overrides, templates: templates, currentMonday: currentMonday)
    }

    static func projectDatedWeek(_ days: [DayProjection]) -> JSONValue {
        .array(days.map { day in
            let courses = day.enabled ? day.courses.map { course -> JSONValue in
                var item = course
                item.domainID = course.domainID ?? day.domainID
                return itemJSON(item, includeDomain: true, includeLabel: false)
            } : []
            let activities = day.enabled ? day.activities.map { itemJSON($0, includeDomain: false, includeLabel: true) } : []
            return .object(["id": .string(day.id), "courses": .array(courses), "activities": .array(activities)])
        })
    }

    static func macDatedDays(monday: Date, sessions: [StudySession], templateDays: [DayProjection]) -> [DayProjection] {
        SyncDates.dayIDs.enumerated().map { index, id in
            let template = templateDays.first(where: { $0.id == id })
            let date = WeekCycle.calendar.date(byAdding: .day, value: index, to: monday) ?? monday
            let daySessions = sessions.filter { WeekCycle.calendar.isDate($0.startAt, inSameDayAs: date) }
                .sorted { $0.startAt < $1.startAt }
            let courses = daySessions.filter { $0.kind == .course }.map { session in
                Item(id: slotID(of: session), kind: .course,
                     start: SyncDates.minutesOfDay(session.startAt), end: SyncDates.minutesOfDay(session.endAt),
                     domainID: session.domainRawValue,
                     label: session.isGeneratedFromWeekPlan || session.title == session.domain.title ? "" : session.title)
            }
            let activities = daySessions.filter { $0.kind != .course }.map { session in
                Item(id: slotID(of: session), kind: session.kind,
                     start: SyncDates.minutesOfDay(session.startAt), end: SyncDates.minutesOfDay(session.endAt),
                     domainID: nil, label: session.title)
            }
            let hasItems = !courses.isEmpty || !activities.isEmpty
            return DayProjection(
                id: id,
                enabled: hasItems || (template?.enabled ?? false),
                domainID: template?.domainID ?? courses.first?.domainID ?? "maths",
                courses: courses,
                activities: activities
            )
        }
    }

    /// Replaces the not-started, not-worked, not-active sessions of one week by the cloud week.
    static func applyDatedWeek(_ days: [DayProjection], monday: Date, to state: inout SyncableState, now: Date) {
        let calendar = WeekCycle.calendar
        let weekKey = "planner-v2-\(SyncDates.dayKey(monday))"
        let planID = WeekCycle.kind(for: monday).rawValue
        let currentChapter: [String: String] = Dictionary(uniqueKeysWithValues: StudyDomainKind.allCases.compactMap { domain in
            state.chapters.first { $0.domain == domain && $0.status != .done }.map { (domain.rawValue, $0.id) }
        })
        for (index, day) in days.enumerated() {
            guard let date = calendar.date(byAdding: .day, value: index, to: monday) else { continue }
            let items = day.enabled ? day.courses.map { course -> Item in
                var item = course
                item.domainID = course.domainID ?? day.domainID
                return item
            } + day.activities : []
            func isLocked(_ session: StudySession) -> Bool {
                session.startAt <= now || session.isWorked || session.id == state.activeSessionID
            }
            var matched = Set<String>()
            state.sessions.removeAll { session in
                guard calendar.isDate(session.startAt, inSameDayAs: date), !isLocked(session) else { return false }
                return !items.contains { $0.id == slotID(of: session) && ($0.kind == .course) == (session.kind == .course) }
            }
            for index in state.sessions.indices where calendar.isDate(state.sessions[index].startAt, inSameDayAs: date) {
                let session = state.sessions[index]
                let slot = slotID(of: session)
                guard let item = items.first(where: { $0.id == slot && ($0.kind == .course) == (session.kind == .course) }) else { continue }
                matched.insert(item.id)
                guard !isLocked(session),
                      let start = calendar.date(bySettingHour: item.start / 60, minute: item.start % 60, second: 0, of: date),
                      let end = calendar.date(bySettingHour: item.end / 60, minute: item.end % 60, second: 0, of: date),
                      start > now else { continue }
                state.sessions[index].startAt = start
                state.sessions[index].endAt = end
                if item.kind == .course {
                    let domain = StudyDomainKind(rawValue: item.domainID ?? day.domainID) ?? .maths
                    if state.sessions[index].domain != domain {
                        state.sessions[index].domainRawValue = domain.rawValue
                        state.sessions[index].chapterID = currentChapter[domain.rawValue]
                    }
                    if session.isGeneratedFromWeekPlan { state.sessions[index].title = domain.title }
                } else {
                    state.sessions[index].kind = item.kind
                    state.sessions[index].title = item.label
                }
            }
            for item in items where !matched.contains(item.id) {
                guard let start = calendar.date(bySettingHour: item.start / 60, minute: item.start % 60, second: 0, of: date),
                      let end = calendar.date(bySettingHour: item.end / 60, minute: item.end % 60, second: 0, of: date),
                      start > now, end > start else { continue }
                let overlapsLocked = state.sessions.contains { $0.startAt < end && start < $0.endAt }
                guard !overlapsLocked else { continue }
                let domain = StudyDomainKind(rawValue: item.domainID ?? day.domainID) ?? .maths
                var session = StudySession(
                    domain: domain,
                    title: item.kind == .course ? (item.label.isEmpty || ["Matin", "Apres-midi", "Soir"].contains(item.label) ? domain.title : item.label) : item.label,
                    startAt: start,
                    endAt: end,
                    kind: item.kind
                )
                if item.kind == .course { session.chapterID = currentChapter[domain.rawValue] }
                session.markGenerated(weekKey: weekKey, planID: planID, dayID: day.id, slotID: item.id)
                state.sessions.append(session)
            }
        }
        state.sessions.sort { $0.startAt < $1.startAt }
        state.materializedWeekKeys.insert(weekKey)
    }

    // MARK: Worked state

    static func reconcileWorkedActivity(for session: StudySession, in state: inout SyncableState, occurredAt: Date) {
        let existing = state.activities.first { isWorkedActivity($0) && $0.sessionID == session.id }?.occurredAt
        state.activities.removeAll { isWorkedActivity($0) && $0.sessionID == session.id }
        guard session.isWorked else { return }
        state.activities.append(StudyActivity(
            kind: session.kind == .course ? .sessionWorked : .sportWorked,
            domainRawValue: session.domainRawValue,
            chapterID: session.chapterID,
            sessionID: session.id,
            occurredAt: existing ?? occurredAt,
            minutes: session.workedMinutes
        ))
    }
}
