import Foundation
import Synchronization
@testable import CFMail

/// Answers `APIClient`'s requests in-process. A test installs one handler for
/// every request; the requests it saw are kept for assertions.
final class StubURLProtocol: URLProtocol {
    struct Reply: Sendable {
        var status = 200
        var body = Data()
        var contentType = "application/json"
        /// Held before answering, to make a response arrive late.
        var delay: TimeInterval = 0

        static func json(_ text: String, status: Int = 200) -> Reply {
            Reply(status: status, body: Data(text.utf8))
        }
    }

    private static let handler = Mutex<(@Sendable (URLRequest) -> Reply)?>(nil)
    private static let seen = Mutex<[String]>([])
    private static let last = Mutex<URLRequest?>(nil)

    static func answer(_ handler: @escaping @Sendable (URLRequest) -> Reply) {
        self.handler.withLock { $0 = handler }
        seen.withLock { $0 = [] }
    }

    /// "METHOD /path" of every request so far.
    static var requests: [String] { seen.withLock { $0 } }
    static var lastRequest: URLRequest? { last.withLock { $0 } }

    static func client() -> APIClient {
        APIClient(baseURL: URL(string: "https://mail.example.test")!, protocolClasses: [StubURLProtocol.self])
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let url = request.url!
        Self.seen.withLock { $0.append("\(request.httpMethod ?? "GET") \(url.path())") }
        Self.last.withLock { $0 = request }
        let reply = Self.handler.withLock { $0 }?(request)
            ?? .json(#"{"error":"Nothing answers this in the test."}"#, status: 404)
        if reply.delay > 0 { Thread.sleep(forTimeInterval: reply.delay) }
        let response = HTTPURLResponse(
            url: url, statusCode: reply.status, httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": reply.contentType]
        )!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: reply.body)
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

extension URLRequest {
    func query(_ name: String) -> String? {
        url.flatMap { URLComponents(url: $0, resolvingAgainstBaseURL: false) }?
            .queryItems?.first { $0.name == name }?.value
    }
}
