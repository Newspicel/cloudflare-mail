import XCTest
@testable import CFMail

/// How the worker's error envelope (api/util.ts `onApiError`) and things that
/// aren't it reach the reader.
final class APIClientErrorTests: XCTestCase {
    private func failure(_ reply: StubURLProtocol.Reply) async -> APIError? {
        StubURLProtocol.answer { _ in reply }
        do {
            try await StubURLProtocol.client().send("POST", "api/labels")
            return nil
        } catch {
            return error as? APIError
        }
    }

    func testTheEnvelopeSentenceIsTheMessage() async throws {
        let error = await failure(.json(
            #"{"error":"Name is required.","code":"bad_request","issues":[{"path":"name","message":"Too small"}]}"#,
            status: 400
        ))
        guard case .http(400, "Name is required.") = error else { return XCTFail("\(String(describing: error))") }
    }

    func testIssuesSpeakWhenThereIsNoSentence() async {
        let error = await failure(.json(
            #"{"code":"bad_request","issues":[{"path":"name","message":"Too small"},{"path":"color","message":"Bad"}]}"#,
            status: 400
        ))
        XCTAssertEqual(error?.errorDescription, "name: Too small; color: Bad")
    }

    func testForbiddenKeepsTheServersWords() async {
        let error = await failure(.json(#"{"error":"You don't have permission to do that.","code":"forbidden"}"#, status: 403))
        guard case .forbidden("You don't have permission to do that.") = error else {
            return XCTFail("\(String(describing: error))")
        }
    }

    func testUnauthorizedMeansSignedOut() async {
        let error = await failure(.json(#"{"error":"Sign in first.","code":"unauthorized"}"#, status: 401))
        XCTAssertEqual(error?.isAuthFailure, true)
    }

    func testAnHTMLErrorPageBecomesAStatusLine() async {
        var reply = StubURLProtocol.Reply.json("<html><body><h1>502 Bad Gateway</h1></body></html>", status: 502)
        reply.contentType = "text/html"
        let error = await failure(reply)
        guard case .http(502, "Request failed (502).") = error else { return XCTFail("\(String(describing: error))") }
    }

    func testAnEmptyBodyBecomesAStatusLine() async {
        let error = await failure(.json("", status: 500))
        guard case .http(500, "Request failed (500).") = error else { return XCTFail("\(String(describing: error))") }
    }

    func testBetterAuthMessagesAndOldCodesRead() async {
        let auth = await failure(.json(#"{"message":"Invalid email or password","code":"INVALID_EMAIL_OR_PASSWORD"}"#, status: 400))
        XCTAssertEqual(auth?.errorDescription, "Invalid email or password")
        let code = await failure(.json(#"{"error":"mailbox_not_found"}"#, status: 404))
        XCTAssertEqual(code?.errorDescription, "Mailbox not found")
    }

    func testEveryRequestDeclaresItsOrigin() async throws {
        StubURLProtocol.answer { _ in .json("{}") }
        try await APIClient(baseURL: URL(string: "http://127.0.0.1:8787/")!, protocolClasses: [StubURLProtocol.self])
            .send("GET", "api/health")
        XCTAssertEqual(StubURLProtocol.lastRequest?.value(forHTTPHeaderField: "Origin"), "http://127.0.0.1:8787")
    }
}
