import Foundation

/// Minimal JSON value used by the cloud sync (docs/SYNC.md, docs/MAC-SYNC.md).
enum JSONValue: Equatable, Sendable, Codable {
    case null
    case bool(Bool)
    case int(Int)
    case double(Double)
    case string(String)
    case array([JSONValue])
    case object([String: JSONValue])

    // MARK: Accessors

    subscript(key: String) -> JSONValue? {
        if case let .object(fields) = self { return fields[key] }
        return nil
    }

    var objectValue: [String: JSONValue]? { if case let .object(v) = self { return v } else { return nil } }
    var arrayValue: [JSONValue]? { if case let .array(v) = self { return v } else { return nil } }
    var stringValue: String? { if case let .string(v) = self { return v } else { return nil } }
    var boolValue: Bool? { if case let .bool(v) = self { return v } else { return nil } }
    var intValue: Int? {
        switch self {
        case let .int(v): v
        case let .double(v) where v.rounded() == v && abs(v) < 9e15: Int(v)
        default: nil
        }
    }
    var isNull: Bool { if case .null = self { return true } else { return false } }

    // MARK: Canonical form (sorted keys, integral doubles printed as integers)

    var canonical: String {
        switch self {
        case .null: return "null"
        case let .bool(v): return v ? "true" : "false"
        case let .int(v): return String(v)
        case let .double(v):
            if v.rounded() == v, abs(v) < 9e15 { return String(Int(v)) }
            return String(v)
        case let .string(v):
            let data = (try? JSONSerialization.data(withJSONObject: [v], options: [.fragmentsAllowed])) ?? Data()
            let text = String(decoding: data, as: UTF8.self)
            return String(text.dropFirst().dropLast())
        case let .array(items): return "[" + items.map(\.canonical).joined(separator: ",") + "]"
        case let .object(fields):
            return "{" + fields.keys.sorted().map { key in
                JSONValue.string(key).canonical + ":" + fields[key]!.canonical
            }.joined(separator: ",") + "}"
        }
    }

    // MARK: Foundation bridge

    init(any: Any?) {
        switch any {
        case nil, is NSNull: self = .null
        case let number as NSNumber:
            if CFGetTypeID(number) == CFBooleanGetTypeID() { self = .bool(number.boolValue) }
            else if CFNumberIsFloatType(number) { self = .double(number.doubleValue) }
            else { self = .int(number.intValue) }
        case let string as String: self = .string(string)
        case let array as [Any]: self = .array(array.map { JSONValue(any: $0) })
        case let dict as [String: Any]: self = .object(dict.mapValues { JSONValue(any: $0) })
        default: self = .null
        }
    }

    var anyValue: Any {
        switch self {
        case .null: NSNull()
        case let .bool(v): v
        case let .int(v): v
        case let .double(v): v
        case let .string(v): v
        case let .array(items): items.map(\.anyValue)
        case let .object(fields): fields.mapValues(\.anyValue)
        }
    }

    func jsonData() throws -> Data {
        try JSONSerialization.data(withJSONObject: anyValue, options: [.fragmentsAllowed, .sortedKeys])
    }

    static func parse(_ data: Data) throws -> JSONValue {
        JSONValue(any: try JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed]))
    }

    // MARK: Codable (used by the sync state file)

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() { self = .null }
        else if let v = try? container.decode(Bool.self) { self = .bool(v) }
        else if let v = try? container.decode(Int.self) { self = .int(v) }
        else if let v = try? container.decode(Double.self) { self = .double(v) }
        else if let v = try? container.decode(String.self) { self = .string(v) }
        else if let v = try? container.decode([JSONValue].self) { self = .array(v) }
        else { self = .object(try container.decode([String: JSONValue].self)) }
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .null: try container.encodeNil()
        case let .bool(v): try container.encode(v)
        case let .int(v): try container.encode(v)
        case let .double(v): try container.encode(v)
        case let .string(v): try container.encode(v)
        case let .array(v): try container.encode(v)
        case let .object(v): try container.encode(v)
        }
    }

    // MARK: Firestore REST value codec

    var firestoreValue: JSONValue {
        switch self {
        case .null: .object(["nullValue": .null])
        case let .bool(v): .object(["booleanValue": .bool(v)])
        case let .int(v): .object(["integerValue": .string(String(v))])
        case let .double(v):
            v.rounded() == v && abs(v) < 9e15
                ? .object(["integerValue": .string(String(Int(v)))])
                : .object(["doubleValue": .double(v)])
        case let .string(v): .object(["stringValue": .string(v)])
        case let .array(items): .object(["arrayValue": .object(["values": .array(items.map(\.firestoreValue))])])
        case let .object(fields): .object(["mapValue": .object(["fields": .object(fields.mapValues(\.firestoreValue))])])
        }
    }

    static func fromFirestore(_ value: JSONValue?) -> JSONValue {
        guard let fields = value?.objectValue else { return .null }
        if fields["nullValue"] != nil { return .null }
        if let v = fields["booleanValue"]?.boolValue { return .bool(v) }
        if let v = fields["integerValue"] {
            if let s = v.stringValue, let i = Int(s) { return .int(i) }
            if let i = v.intValue { return .int(i) }
        }
        if let v = fields["doubleValue"] {
            if case let .double(d) = v { return .double(d) }
            if let i = v.intValue { return .double(Double(i)) }
        }
        if let v = fields["stringValue"]?.stringValue { return .string(v) }
        if let v = fields["timestampValue"]?.stringValue { return .string(v) }
        if let array = fields["arrayValue"] { return .array((array["values"]?.arrayValue ?? []).map { fromFirestore($0) }) }
        if let map = fields["mapValue"] {
            return .object((map["fields"]?.objectValue ?? [:]).mapValues { fromFirestore($0) })
        }
        return .null
    }
}

extension JSONValue: ExpressibleByStringLiteral, ExpressibleByIntegerLiteral, ExpressibleByBooleanLiteral {
    init(stringLiteral value: String) { self = .string(value) }
    init(integerLiteral value: Int) { self = .int(value) }
    init(booleanLiteral value: Bool) { self = .bool(value) }
}

enum SyncDates {
    nonisolated(unsafe) static let isoFormatter: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        formatter.timeZone = TimeZone(identifier: "UTC")
        return formatter
    }()
    nonisolated(unsafe) static let isoNoFraction: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime]
        return formatter
    }()

    /// Same shape as JavaScript `toISOString()` (millisecond precision, UTC).
    static func iso(_ date: Date) -> String {
        let ms = (date.timeIntervalSince1970 * 1000).rounded()
        return isoFormatter.string(from: Date(timeIntervalSince1970: ms / 1000))
    }

    static func date(_ value: JSONValue?) -> Date? {
        guard let text = value?.stringValue else { return nil }
        return isoFormatter.date(from: text) ?? isoNoFraction.date(from: text)
    }

    static func millis(_ date: Date) -> Int { Int((date.timeIntervalSince1970 * 1000).rounded()) }

    nonisolated(unsafe) static let dayFormatter: DateFormatter = {
        let formatter = DateFormatter()
        formatter.calendar = WeekCycle.calendar
        formatter.timeZone = WeekCycle.timeZone
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "yyyy-MM-dd"
        return formatter
    }()

    static func dayKey(_ date: Date) -> String { dayFormatter.string(from: date) }
    static func day(_ key: String) -> Date? { dayFormatter.date(from: key) }

    static func minutesOfDay(_ date: Date) -> Int {
        let calendar = WeekCycle.calendar
        return calendar.component(.hour, from: date) * 60 + calendar.component(.minute, from: date)
    }

    static func time(_ minutes: Int) -> String { String(format: "%02d:%02d", minutes / 60, minutes % 60) }

    static func minutes(_ value: JSONValue?) -> Int? {
        guard let text = value?.stringValue else { return nil }
        return PlanningSlot.minutes(from: text)
    }

    static let dayIDs = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]
}
