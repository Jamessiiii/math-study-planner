import AppKit
import CryptoKit
import Foundation
import Network

/// Google sign-in for a desktop app: system browser + loopback redirect (127.0.0.1) + PKCE.
/// The OAuth client ("Desktop app" type, project math-planner-lhwe) is read from
/// `oauth-client.json` in the app resources (never committed to git).
enum GoogleDesktopAuth {
    struct Client: Sendable {
        var id: String
        var secret: String?
    }

    static func loadClient() -> Client? {
        var candidates: [URL] = []
        if let url = Bundle.main.url(forResource: "oauth-client", withExtension: "json") { candidates.append(url) }
        if let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first {
            candidates.append(support.appendingPathComponent("MathStudyPlanner/oauth-client.json"))
        }
        if let path = ProcessInfo.processInfo.environment["MATH_STUDY_PLANNER_OAUTH_CLIENT"] {
            candidates.insert(URL(fileURLWithPath: path), at: 0)
        }
        for url in candidates {
            guard let data = try? Data(contentsOf: url), let json = try? JSONValue.parse(data) else { continue }
            let body = json["installed"] ?? json["web"] ?? json
            if let id = body["client_id"]?.stringValue {
                return Client(id: id, secret: body["client_secret"]?.stringValue)
            }
        }
        return nil
    }

    private static func base64url(_ data: Data) -> String {
        data.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }

    private static func random(_ count: Int) -> String {
        var bytes = [UInt8](repeating: 0, count: count)
        _ = SecRandomCopyBytes(kSecRandomDefault, count, &bytes)
        return base64url(Data(bytes))
    }

    /// Opens the browser and returns a Google ID token once the user has consented.
    @MainActor
    static func signIn(client: Client, timeout: TimeInterval = 300) async throws -> String {
        let verifier = random(48)
        let challenge = base64url(Data(SHA256.hash(data: Data(verifier.utf8))))
        let state = random(16)
        let receiver = try LoopbackReceiver()
        let port = try await receiver.start()
        let redirect = "http://127.0.0.1:\(port)"
        var components = URLComponents(string: "https://accounts.google.com/o/oauth2/v2/auth")!
        components.queryItems = [
            URLQueryItem(name: "client_id", value: client.id),
            URLQueryItem(name: "redirect_uri", value: redirect),
            URLQueryItem(name: "response_type", value: "code"),
            URLQueryItem(name: "scope", value: "openid email profile"),
            URLQueryItem(name: "code_challenge", value: challenge),
            URLQueryItem(name: "code_challenge_method", value: "S256"),
            URLQueryItem(name: "state", value: state),
            URLQueryItem(name: "prompt", value: "select_account"),
        ]
        NSWorkspace.shared.open(components.url!)
        defer { receiver.stop() }
        let query = try await receiver.waitForRedirect(timeout: timeout)
        guard query["state"] == state else { throw SyncError(message: "Réponse de connexion inattendue (state).") }
        if let error = query["error"] { throw SyncError(message: "Connexion Google refusée : \(error)") }
        guard let code = query["code"] else { throw SyncError(message: "Code d'autorisation absent.") }

        var request = URLRequest(url: URL(string: "https://oauth2.googleapis.com/token")!)
        request.httpMethod = "POST"
        request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        var form = URLComponents()
        form.queryItems = [
            URLQueryItem(name: "code", value: code),
            URLQueryItem(name: "client_id", value: client.id),
            URLQueryItem(name: "code_verifier", value: verifier),
            URLQueryItem(name: "redirect_uri", value: redirect),
            URLQueryItem(name: "grant_type", value: "authorization_code"),
        ] + (client.secret.map { [URLQueryItem(name: "client_secret", value: $0)] } ?? [])
        request.httpBody = (form.percentEncodedQuery ?? "").replacingOccurrences(of: "+", with: "%2B").data(using: .utf8)
        let (data, response) = try await URLSession.shared.data(for: request)
        let body = (try? JSONValue.parse(data)) ?? .null
        guard (response as? HTTPURLResponse)?.statusCode == 200, let idToken = body["id_token"]?.stringValue else {
            throw SyncError(message: "Échange du code refusé : \(body["error_description"]?.stringValue ?? body["error"]?.stringValue ?? "inconnu")")
        }
        return idToken
    }
}

/// One-shot HTTP listener on 127.0.0.1 that captures the OAuth redirect query.
final class LoopbackReceiver: @unchecked Sendable {
    private let listener: NWListener
    private let queue = DispatchQueue(label: "math-study-planner.oauth-loopback")
    private var continuation: CheckedContinuation<[String: String], Error>?
    private var finished = false

    init() throws {
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = NWEndpoint.hostPort(host: "127.0.0.1", port: .any)
        listener = try NWListener(using: parameters)
    }

    func start() async throws -> UInt16 {
        try await withCheckedThrowingContinuation { (ready: CheckedContinuation<UInt16, Error>) in
            let resumed = OnceFlag()
            listener.stateUpdateHandler = { [weak self] state in
                guard !resumed.value else { return }
                switch state {
                case .ready:
                    resumed.value = true
                    ready.resume(returning: self?.listener.port?.rawValue ?? 0)
                case let .failed(error):
                    resumed.value = true
                    ready.resume(throwing: error)
                default: break
                }
            }
            listener.newConnectionHandler = { [weak self] connection in self?.handle(connection) }
            listener.start(queue: queue)
        }
    }

    func waitForRedirect(timeout: TimeInterval) async throws -> [String: String] {
        try await withCheckedThrowingContinuation { continuation in
            queue.async {
                self.continuation = continuation
                self.queue.asyncAfter(deadline: .now() + timeout) {
                    self.finish(.failure(SyncError(message: "Délai de connexion dépassé.")))
                }
            }
        }
    }

    func stop() { listener.cancel() }

    private func finish(_ result: Result<[String: String], Error>) {
        guard !finished, let continuation else { return }
        finished = true
        self.continuation = nil
        continuation.resume(with: result)
    }

    private func handle(_ connection: NWConnection) {
        connection.start(queue: queue)
        connection.receive(minimumIncompleteLength: 1, maximumLength: 16_384) { [weak self] data, _, _, _ in
            guard let self else { return }
            let request = String(decoding: data ?? Data(), as: UTF8.self)
            let target = request.split(separator: " ").dropFirst().first.map(String.init) ?? "/"
            let query = URLComponents(string: "http://127.0.0.1\(target)")?.queryItems ?? []
            let values = Dictionary(query.map { ($0.name, $0.value ?? "") }, uniquingKeysWith: { first, _ in first })
            let isCallback = values["code"] != nil || values["error"] != nil
            let page = isCallback
                ? "<html><body style=\"font-family:-apple-system;padding:40px\"><h2>Math Study Planner</h2><p>Connexion terminée. Vous pouvez fermer cet onglet.</p></body></html>"
                : "<html><body></body></html>"
            let response = "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: \(page.utf8.count)\r\nConnection: close\r\n\r\n\(page)"
            connection.send(content: Data(response.utf8), completion: .contentProcessed { _ in connection.cancel() })
            if isCallback { self.finish(.success(values)) }
        }
    }
}

/// Mutable flag shared with Network callbacks, which all run on the receiver's serial queue.
final class OnceFlag: @unchecked Sendable {
    var value = false
}
