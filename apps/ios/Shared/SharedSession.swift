import Foundation

/// The session as the app leaves it in the shared Keychain group, so the
/// notification extension can ask the server for an alert's wording.
nonisolated enum SharedSession {
    static let cookiesKey = "cfmail.cookies"
    static let serverKey = "cfmail.server"

    /// One cookie of the app's jar, as `CookieJar` snapshots it.
    struct Cookie: Codable, Sendable {
        var name: String
        var value: String
        var domain: String
        var path: String
        var expires: Date?
        var isSecure: Bool
        var isHTTPOnly: Bool

        func applies(to url: URL, at now: Date = .now) -> Bool {
            if let expires, expires <= now { return false }
            guard let host = url.host()?.lowercased(), !value.isEmpty else { return false }
            if isSecure && url.scheme != "https" { return false }
            let domain = domain.lowercased()
            let bare = domain.hasPrefix(".") ? String(domain.dropFirst()) : domain
            return host == bare || host.hasSuffix("." + bare)
        }
    }

    /// `ServerConfig`'s wire form.
    struct Server: Codable, Sendable {
        var baseURL: URL
    }

    /// The value of the `Origin` header every request to `baseURL` carries.
    static func origin(of baseURL: URL) -> String {
        var comps = URLComponents()
        comps.scheme = baseURL.scheme
        comps.host = baseURL.host()
        comps.port = baseURL.port
        return comps.url?.absoluteString ?? baseURL.absoluteString
    }

    static func cookies() -> [Cookie] {
        guard let data = Keychain.get(cookiesKey, accessGroup: Keychain.sharedAccessGroup) else { return [] }
        return (try? JSONDecoder().decode([Cookie].self, from: data)) ?? []
    }

    static func server() -> URL? {
        guard let data = Keychain.get(serverKey, accessGroup: Keychain.sharedAccessGroup) else { return nil }
        return (try? JSONDecoder().decode(Server.self, from: data))?.baseURL
    }

    /// The `Cookie` header for `url`, nil when no stored cookie applies.
    static func cookieHeader(for url: URL, from cookies: [Cookie], at now: Date = .now) -> String? {
        let pairs = cookies.filter { $0.applies(to: url, at: now) }.map { "\($0.name)=\($0.value)" }
        return pairs.isEmpty ? nil : pairs.joined(separator: "; ")
    }
}

/// What `GET /api/push/preview/:messageId` answers (`PushPreviewDto`).
nonisolated struct PushPreview: Codable, Sendable, Hashable {
    var title: String
    var subtitle: String
    var body: String
    var unreadTotal: Int

    /// The request the notification extension makes, with the app's session
    /// and `Origin`; nil without a session for that server.
    static func request(
        messageId: String, baseURL: URL, cookies: [SharedSession.Cookie], now: Date = .now
    ) -> URLRequest? {
        let url = baseURL.appendingPathComponent("api/push/preview/\(messageId)")
        guard let cookie = SharedSession.cookieHeader(for: url, from: cookies, at: now) else { return nil }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 20)
        req.httpShouldHandleCookies = false
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue(SharedSession.origin(of: baseURL), forHTTPHeaderField: "Origin")
        req.setValue(cookie, forHTTPHeaderField: "Cookie")
        return req
    }
}
