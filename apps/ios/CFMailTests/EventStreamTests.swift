import XCTest
@testable import CFMail

/// The stream as the app consumes it, served in-process.
final class EventStreamTests: XCTestCase {
    /// A deploy ends the stream with `event: reconnect`: the app reopens at
    /// once, without a disconnect or a backoff, and an event name it doesn't
    /// know is skipped rather than breaking the stream.
    func testAReconnectEventReopensAtOnce() async {
        StubURLProtocol.answer { request in
            guard request.url?.path() == "/api/stream" else { return .json("{}", status: 404) }
            let opened = StubURLProtocol.requests.filter { $0 == "GET /api/stream" }.count
            let body = opened == 1
                ? ": connected\n\nevent: something-new\ndata: {\"x\":1}\n\nevent: reconnect\ndata: {}\n\n"
                : "data: {\"type\":\"ping\",\"ts\":1}\n\n"
            return StubURLProtocol.Reply(status: 200, body: Data(body.utf8), contentType: "text/event-stream")
        }
        var seen: [String] = []
        let start = ContinuousClock.now
        for await signal in EventStream(client: StubURLProtocol.client()).signals() {
            switch signal {
            case .connected: seen.append("connected")
            case .disconnected: seen.append("disconnected")
            case .unauthorized: seen.append("unauthorized")
            case .event(let event): seen.append("\(event)")
            }
            if seen.count == 3 { break }
        }
        XCTAssertEqual(seen, ["connected", "connected", "ping"])
        XCTAssertLessThan(ContinuousClock.now - start, .milliseconds(900), "the reopen waited for a backoff")
    }
}
