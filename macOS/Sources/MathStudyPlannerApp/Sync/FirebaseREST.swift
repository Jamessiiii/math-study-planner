import Foundation
import Security

/// Public Firebase configuration of project math-planner-lhwe (same as the PWA's firebase-config.js).
enum FirebaseConfig {
    static let apiKey = "AIzaSyAokrqXue90hbo8KWWZrNhGl9iB0JO2SYk"
    static let projectID = "math-planner-lhwe"
    static var documentsRoot: String { "projects/\(projectID)/databases/(default)/documents" }
}

struct SyncError: LocalizedError, Sendable {
    let message: String
    var errorDescription: String? { message }
    static let conflict = SyncError(message: "conflict")
}

/// Signed-in Firebase user. The refresh token is persisted in the Keychain only.
struct FirebaseSession: Codable, Sendable, Equatable {
    var uid: String
    var email: String?
    var refreshToken: String
    var idToken: String?
    var expiresAt: Date?
}

enum FirebaseAuthREST {
    private static func post(_ url: String, form: [String: String]? = nil, json: JSONValue? = nil) async throws -> JSONValue {
        guard let endpoint = URL(string: url) else { throw SyncError(message: "URL invalide") }
        var request = URLRequest(url: endpoint)
        request.httpMethod = "POST"
        request.timeoutInterval = 30
        if let form {
            request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
            var components = URLComponents()
            components.queryItems = form.map { URLQueryItem(name: $0.key, value: $0.value) }
            request.httpBody = (components.percentEncodedQuery ?? "")
                .replacingOccurrences(of: "+", with: "%2B")
                .data(using: .utf8)
        } else if let json {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try json.jsonData()
        }
        let (data, response) = try await URLSession.shared.data(for: request)
        let body = (try? JSONValue.parse(data)) ?? .null
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            let message = body["error"]?["message"]?.stringValue
                ?? body["error_description"]?.stringValue
                ?? body["error"]?.stringValue
                ?? "HTTP \((response as? HTTPURLResponse)?.statusCode ?? 0)"
            throw SyncError(message: message)
        }
        return body
    }

    private static func session(from body: JSONValue, fallbackEmail: String? = nil) throws -> FirebaseSession {
        guard let uid = body["localId"]?.stringValue ?? body["user_id"]?.stringValue,
              let refresh = body["refreshToken"]?.stringValue ?? body["refresh_token"]?.stringValue,
              let idToken = body["idToken"]?.stringValue ?? body["id_token"]?.stringValue else {
            throw SyncError(message: "Réponse d'authentification incomplète")
        }
        let expires = Int(body["expiresIn"]?.stringValue ?? body["expires_in"]?.stringValue ?? "3600") ?? 3600
        return FirebaseSession(
            uid: uid,
            email: body["email"]?.stringValue ?? fallbackEmail,
            refreshToken: refresh,
            idToken: idToken,
            expiresAt: Date().addingTimeInterval(TimeInterval(expires))
        )
    }

    static func signIn(email: String, password: String) async throws -> FirebaseSession {
        let body = try await post(
            "https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=\(FirebaseConfig.apiKey)",
            json: .object(["email": .string(email), "password": .string(password), "returnSecureToken": true])
        )
        return try session(from: body)
    }

    /// Exchanges a Google ID token (desktop OAuth flow) for a Firebase session.
    static func signIn(googleIDToken: String) async throws -> FirebaseSession {
        var components = URLComponents()
        components.queryItems = [
            URLQueryItem(name: "id_token", value: googleIDToken),
            URLQueryItem(name: "providerId", value: "google.com"),
        ]
        let body = try await post(
            "https://identitytoolkit.googleapis.com/v1/accounts:signInWithIdp?key=\(FirebaseConfig.apiKey)",
            json: .object([
                "postBody": .string(components.percentEncodedQuery ?? ""),
                "requestUri": "http://localhost",
                "returnSecureToken": true,
                "returnIdpCredential": true,
            ])
        )
        return try session(from: body)
    }

    static func refreshed(_ session: FirebaseSession) async throws -> FirebaseSession {
        if let token = session.idToken, let expires = session.expiresAt, expires > Date().addingTimeInterval(120) {
            _ = token
            return session
        }
        let body = try await post(
            "https://securetoken.googleapis.com/v1/token?key=\(FirebaseConfig.apiKey)",
            form: ["grant_type": "refresh_token", "refresh_token": session.refreshToken]
        )
        var next = try self.session(from: body, fallbackEmail: session.email)
        if next.email == nil { next.email = session.email }
        return next
    }
}

/// Keychain storage for the Firebase refresh token (never written to disk in clear).
enum SyncKeychain {
    static let service = "com.mathstudyplanner.sync"
    static let account = "firebase-session"

    static func load() -> FirebaseSession? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var item: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess, let data = item as? Data else { return nil }
        guard var session = try? JSONDecoder().decode(FirebaseSession.self, from: data) else { return nil }
        session.idToken = nil
        session.expiresAt = nil
        return session
    }

    @discardableResult
    static func save(_ session: FirebaseSession) -> Bool {
        var stored = session
        stored.idToken = nil
        stored.expiresAt = nil
        guard let data = try? JSONEncoder().encode(stored) else { return false }
        delete()
        let attributes: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecAttrLabel as String: "Math Study Planner — synchronisation",
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
            kSecValueData as String: data,
        ]
        return SecItemAdd(attributes as CFDictionary, nil) == errSecSuccess
    }

    static func delete() {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        SecItemDelete(query as CFDictionary)
    }
}

/// One cloud document of users/{uid}/state/{name}.
struct RemoteEntry: Equatable, Sendable {
    var v: JSONValue
    var t: Int
    var d: Bool
}

struct RemoteDocument: Sendable {
    var exists = false
    var updateTime: String?
    var entries: [String: RemoteEntry] = [:]

    func live(_ key: String) -> JSONValue? {
        guard let entry = entries[key], !entry.d else { return nil }
        return entry.v
    }
}

enum SyncDoc: String, CaseIterable, Sendable {
    case progress, activity, history, settings, overrides, templates
}

struct CloudSnapshot: Sendable {
    var docs: [SyncDoc: RemoteDocument] = Dictionary(uniqueKeysWithValues: SyncDoc.allCases.map { ($0, RemoteDocument()) })
    subscript(doc: SyncDoc) -> RemoteDocument { docs[doc] ?? RemoteDocument() }
}

struct CloudChange: Sendable {
    var doc: SyncDoc
    var key: String
    var value: JSONValue?
}

enum FirestoreREST {
    private static func request(_ path: String, token: String, body: JSONValue) async throws -> (Int, JSONValue) {
        guard let url = URL(string: "https://firestore.googleapis.com/v1/\(path)") else { throw SyncError(message: "URL invalide") }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.timeoutInterval = 30
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try body.jsonData()
        let (data, response) = try await URLSession.shared.data(for: request)
        return ((response as? HTTPURLResponse)?.statusCode ?? 0, (try? JSONValue.parse(data)) ?? .null)
    }

    static func documentName(uid: String, _ doc: SyncDoc) -> String {
        "\(FirebaseConfig.documentsRoot)/users/\(uid)/state/\(doc.rawValue)"
    }

    static func read(uid: String, token: String) async throws -> CloudSnapshot {
        let names = SyncDoc.allCases.map { JSONValue.string(documentName(uid: uid, $0)) }
        let (status, body) = try await request("\(FirebaseConfig.documentsRoot):batchGet", token: token, body: .object(["documents": .array(names)]))
        guard status == 200, let rows = body.arrayValue else {
            throw SyncError(message: "Lecture Firestore impossible (\(status)) \(body.arrayValue?.first?["error"]?["message"]?.stringValue ?? body["error"]?["message"]?.stringValue ?? "")")
        }
        var snapshot = CloudSnapshot()
        for row in rows {
            guard let found = row["found"], let name = found["name"]?.stringValue,
                  let doc = SyncDoc(rawValue: String(name.split(separator: "/").last ?? "")) else { continue }
            let entries = JSONValue.fromFirestore(found["fields"]?["entries"]).objectValue ?? [:]
            var parsed: [String: RemoteEntry] = [:]
            for (key, value) in entries {
                parsed[key] = RemoteEntry(v: value["v"] ?? .null, t: value["t"]?.intValue ?? 0, d: value["d"]?.boolValue ?? false)
            }
            snapshot.docs[doc] = RemoteDocument(exists: true, updateTime: found["updateTime"]?.stringValue, entries: parsed)
        }
        return snapshot
    }

    static func quote(_ segment: String) -> String {
        if segment.range(of: "^[A-Za-z_][A-Za-z_0-9]*$", options: .regularExpression) != nil { return segment }
        return "`" + segment.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "`", with: "\\`") + "`"
    }

    /// Builds one atomic commit (field-level entries.<key> writes, strictly increasing t).
    static func commitBody(uid: String, snapshot: CloudSnapshot, changes: [CloudChange], now: Date = Date(), by: String = "mac") -> (JSONValue, [String: RemoteEntry]) {
        var writes: [JSONValue] = []
        var stamped: [String: RemoteEntry] = [:]
        let nowMs = SyncDates.millis(now)
        for doc in SyncDoc.allCases {
            let docChanges = changes.filter { $0.doc == doc }
            guard !docChanges.isEmpty else { continue }
            let state = snapshot[doc]
            var fields: [String: JSONValue] = [:]
            var mask: [JSONValue] = ["schema", "clientUpdatedAt"]
            for change in docChanges {
                let previous = state.entries[change.key]?.t ?? 0
                let entry = RemoteEntry(v: change.value ?? .null, t: max(nowMs, previous + 1), d: change.value == nil)
                stamped["\(doc.rawValue)/\(change.key)"] = entry
                fields[change.key] = JSONValue.object(["v": entry.v, "t": .int(entry.t), "d": .bool(entry.d), "by": .string(by)]).firestoreValue
                mask.append(.string("entries.\(quote(change.key))"))
            }
            writes.append(.object([
                "update": .object([
                    "name": .string(documentName(uid: uid, doc)),
                    "fields": .object([
                        "schema": JSONValue.int(3).firestoreValue,
                        "clientUpdatedAt": JSONValue.string(SyncDates.iso(now)).firestoreValue,
                        "entries": .object(["mapValue": .object(["fields": .object(fields)])]),
                    ]),
                ]),
                "updateMask": .object(["fieldPaths": .array(mask)]),
                "updateTransforms": .array([
                    .object(["fieldPath": "updatedAt", "setToServerValue": "REQUEST_TIME"]),
                    .object(["fieldPath": "rev", "increment": JSONValue.int(1).firestoreValue]),
                ]),
                "currentDocument": state.exists
                    ? .object(["updateTime": .string(state.updateTime ?? "")])
                    : .object(["exists": false]),
            ]))
        }
        return (.object(["writes": .array(writes)]), stamped)
    }

    static func commit(uid: String, token: String, snapshot: CloudSnapshot, changes: [CloudChange]) async throws {
        guard !changes.isEmpty else { return }
        let (body, _) = commitBody(uid: uid, snapshot: snapshot, changes: changes)
        let (status, response) = try await request("\(FirebaseConfig.documentsRoot):commit", token: token, body: body)
        if status == 200 { return }
        let message = response["error"]?["message"]?.stringValue ?? ""
        let state = response["error"]?["status"]?.stringValue ?? ""
        if ["FAILED_PRECONDITION", "ABORTED", "ALREADY_EXISTS", "NOT_FOUND"].contains(state) { throw SyncError.conflict }
        throw SyncError(message: "Écriture Firestore refusée (\(status)) \(message)")
    }
}
