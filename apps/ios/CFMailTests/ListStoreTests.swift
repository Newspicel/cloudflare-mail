import XCTest
@testable import CFMail

/// The list store's transitions: each list is its own value, and opening
/// another replaces it whole.
@MainActor
final class ListStoreTests: XCTestCase {
    nonisolated private static func thread(_ id: String, mailbox: String) -> String {
        #"{"id":"\#(id)","mailboxId":"\#(mailbox)","subject":"\#(id)","subjectNorm":"\#(id)","lastMsgAt":"2026-01-01T00:00:00.000Z","msgCount":1,"participants":[{"address":"a@example.com","name":null}],"unreadCount":1,"aiSummary":null,"aiCategory":"promotion","aiPriority":null,"trashed":false,"trashedAt":null,"spam":false,"bimiSenders":[]}"#
    }

    /// Mailbox "slow" answers late; every other mailbox at once.
    override func setUp() {
        StubURLProtocol.answer { request in
            let path = request.url?.path() ?? ""
            if path == "/api/threads", let mailbox = request.query("mailboxId") {
                let row = Self.thread("t-" + mailbox, mailbox: mailbox)
                var reply = StubURLProtocol.Reply.json(#"{"threads":[\#(row)],"nextCursor":null}"#)
                if mailbox == "slow" { reply.delay = 0.8 }
                return reply
            }
            if path == "/api/threads/counts" { return .json(#"{"counts":{}}"#) }
            if path == "/api/labels" { return .json(#"{"labels":[]}"#) }
            if path == "/api/labels/by-threads" { return .json(#"{"labels":{}}"#) }
            return .json(#"{"error":"Not here."}"#, status: 404)
        }
    }

    /// The store holds its app unowned.
    private var app: AppModel?

    private func store() -> MailStore {
        let app = AppModel()
        self.app = app
        return MailStore(client: StubURLProtocol.client(), app: app)
    }

    private func eventually(_ timeout: Duration = .seconds(3), _ condition: () -> Bool) async throws {
        let deadline = ContinuousClock.now + timeout
        while !condition(), ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(20)) }
    }

    func testOpeningAnotherListReplacesTheTab() async throws {
        let mail = store()
        mail.select(scope: .mailbox("a"), view: .inbox)
        mail.category = .promotions
        XCTAssertEqual(mail.category, .promotions)

        mail.select(scope: .mailbox("b"), view: .inbox)
        XCTAssertEqual(mail.category, .all)
        mail.select(scope: .mailbox(APIClient.allMailboxes), view: .inbox)
        XCTAssertEqual(mail.category, .all, "coming back doesn't bring another list's tab")

        mail.category = .updates
        mail.view = .sent
        XCTAssertEqual(mail.category, .all)
        try await eventually { !mail.isLoadingList }
    }

    func testOpeningTheSameListAgainKeepsIt() async throws {
        let mail = store()
        mail.select(scope: .mailbox("a"), view: .inbox)
        try await eventually { mail.threads.count == 1 }
        mail.category = .promotions
        mail.select(scope: .mailbox("a"), view: .inbox)
        XCTAssertEqual(mail.category, .promotions)
        XCTAssertEqual(mail.threads.map(\.id), ["t-a"])
    }

    func testALateResponseForAnOldListIsDropped() async throws {
        let mail = store()
        mail.select(scope: .mailbox("slow"), view: .inbox)
        try await eventually { StubURLProtocol.requests.contains("GET /api/threads") }
        mail.select(scope: .mailbox("b"), view: .inbox)
        try await eventually { mail.threads.map(\.id) == ["t-b"] }
        try await Task.sleep(for: .seconds(1.2))
        XCTAssertEqual(mail.threads.map(\.id), ["t-b"])
        XCTAssertEqual(mail.scope, .mailbox("b"))
        XCTAssertNil(mail.listError)
    }
}
