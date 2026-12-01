import XCTest
@testable import CFMail

/// A device token belongs to the session it was registered for: signing out
/// stops pushes on the device whatever the server says, and what the server
/// may still hold is removed by the next sign-in. Removal needs no session.
@MainActor
final class PushRegistrationTests: XCTestCase {
    private let token = Data([0xAB, 0xCD, 0x01])
    private let hex = "abcd01"
    private var remote: [Bool] = []
    private let defaults = UserDefaults(suiteName: "push-\(UUID().uuidString)")!

    private func registration() -> PushRegistration {
        PushRegistration(defaults: defaults) { [weak self] in self?.remote.append($0) }
    }

    private func answer(put: Int = 200, delete: Int = 204, putDelay: TimeInterval = 0) {
        StubURLProtocol.answer { req in
            switch req.httpMethod {
            case "PUT": StubURLProtocol.Reply(status: put, body: Data(#"{"active":true}"#.utf8), delay: putDelay)
            case "DELETE": StubURLProtocol.Reply(status: delete, body: delete == 204 ? Data() : Data(#"{"error":"Try again later."}"#.utf8))
            default: .json("{}", status: 404)
            }
        }
    }

    /// Another suite's store may still be loading in the background.
    private var pushRequests: [String] { StubURLProtocol.requests.filter { $0.contains("/api/push/") } }

    private func waitFor(_ request: String) async {
        for _ in 0..<100 where !pushRequests.contains(request) {
            try? await Task.sleep(for: .milliseconds(20))
        }
    }

    func testSignOutRemovesTheTokenWithoutTheSession() async {
        answer()
        let push = registration()
        push.begin(client: StubURLProtocol.client())
        push.didRegister(deviceToken: token)
        await waitFor("PUT /api/push/devices")
        await push.signOut(client: StubURLProtocol.client()).value
        XCTAssertEqual(pushRequests, ["PUT /api/push/devices", "DELETE /api/push/devices/\(hex)"])
        XCTAssertNil(StubURLProtocol.lastRequest?.value(forHTTPHeaderField: "Cookie"))
        XCTAssertEqual(push.state, .init())
        XCTAssertEqual(remote, [false])
    }

    /// The server can't be told (offline): the device stops taking pushes
    /// anyway, and the next sign-in, whoever's, removes the token.
    func testATokenTheServerKeptIsRemovedByTheNextSignIn() async {
        answer(delete: 503)
        let push = registration()
        push.begin(client: StubURLProtocol.client())
        push.didRegister(deviceToken: token)
        await waitFor("PUT /api/push/devices")
        await push.signOut(client: StubURLProtocol.client()).value
        XCTAssertEqual(remote, [false])
        XCTAssertFalse(push.suppressesLocalMailAlerts)
        XCTAssertEqual(push.state.orphaned, [hex])
        XCTAssertEqual(registration().state.orphaned, [hex], "an orphan must outlive the process")

        answer()
        let next = registration()
        next.begin(client: StubURLProtocol.client())
        await waitFor("DELETE /api/push/devices/\(hex)")
        await next.signOut(client: nil).value
        XCTAssertEqual(pushRequests, ["DELETE /api/push/devices/\(hex)"])
        XCTAssertEqual(next.state.orphaned, [])
    }

    /// A registration still in flight at sign-out finishes first, so the
    /// removal can't be overtaken by it.
    func testARegistrationInFlightIsUndoneAfterItLands() async {
        answer(putDelay: 0.5)
        let push = registration()
        push.begin(client: StubURLProtocol.client())
        push.didRegister(deviceToken: token)
        await waitFor("PUT /api/push/devices")
        let departure = push.signOut(client: StubURLProtocol.client())
        XCTAssertEqual(remote, [false])
        await departure.value
        XCTAssertEqual(pushRequests, ["PUT /api/push/devices", "DELETE /api/push/devices/\(hex)"])
        XCTAssertFalse(push.suppressesLocalMailAlerts, "a reply for the ended session switched push on")
        XCTAssertEqual(push.state.orphaned, [])
    }

    func testARegistrationQueuedForAnEndedSessionNeverGoesOut() async {
        answer()
        let push = registration()
        push.begin(client: StubURLProtocol.client())
        push.didRegister(deviceToken: token)
        await push.signOut(client: StubURLProtocol.client()).value
        XCTAssertFalse(pushRequests.contains("PUT /api/push/devices"))
    }

    func testATokenArrivingAfterSignOutRegistersNothing() async {
        answer()
        let push = registration()
        push.begin(client: StubURLProtocol.client())
        await push.signOut(client: StubURLProtocol.client()).value
        push.didRegister(deviceToken: token)
        await push.signOut(client: StubURLProtocol.client()).value
        XCTAssertEqual(pushRequests, [])
        XCTAssertNil(push.state.token)
    }
}
