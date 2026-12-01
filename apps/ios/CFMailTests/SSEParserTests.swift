import XCTest
@testable import CFMail

final class SSEParserTests: XCTestCase {
    private func messages(_ stream: String, parser: inout SSEParser) -> [SSEParser.Message] {
        Data(stream.utf8).compactMap { parser.push($0) }
    }

    private func messages(_ stream: String) -> [SSEParser.Message] {
        var parser = SSEParser()
        return messages(stream, parser: &parser)
    }

    func testABlankLineDispatchesWhatCameBefore() {
        XCTAssertEqual(messages("event: ping\ndata: {\"type\":\"ping\"}\n"), [])
        XCTAssertEqual(
            messages("event: ping\ndata: {\"type\":\"ping\"}\n\n"),
            [.init(event: "ping", data: #"{"type":"ping"}"#)]
        )
    }

    func testDataLinesJoinWithNewlines() {
        XCTAssertEqual(messages("data: one\ndata: two\ndata:\n\n"), [.init(event: "message", data: "one\ntwo\n")])
    }

    func testAnEventNameIsKeptWhateverItIs() {
        XCTAssertEqual(
            messages("event: reconnect\ndata: {}\n\nevent: from-the-future\ndata: x\n\n"),
            [.init(event: "reconnect", data: "{}"), .init(event: "from-the-future", data: "x")]
        )
    }

    func testCommentsAndUnknownFieldsAreIgnored() {
        XCTAssertEqual(messages(": connected\n\n"), [])
        XCTAssertEqual(messages(": hi\nid: 7\nfoo\ndata:x\n\n"), [.init(event: "message", data: "x")])
    }

    func testOnlyOneLeadingSpaceIsStripped() {
        XCTAssertEqual(messages("data:  padded\n\n"), [.init(event: "message", data: " padded")])
    }

    func testCRLFAndBareCREndLines() {
        XCTAssertEqual(
            messages("data: a\r\n\r\ndata: b\r\rdata: c\n\n"),
            [.init(event: "message", data: "a"), .init(event: "message", data: "b"), .init(event: "message", data: "c")]
        )
    }

    func testTheEventTypeLastsOneMessage() {
        XCTAssertEqual(
            messages("event: new_message\ndata: 1\n\ndata: 2\n\n"),
            [.init(event: "new_message", data: "1"), .init(event: "message", data: "2")]
        )
    }

    func testRetrySetsTheReconnectionDelay() {
        var parser = SSEParser()
        XCTAssertEqual(messages("retry: 2500\n\n", parser: &parser), [])
        XCTAssertEqual(parser.retry, .milliseconds(2500))
        _ = messages("retry: soon\nretry: -1\nretry: +5\n\n", parser: &parser)
        XCTAssertEqual(parser.retry, .milliseconds(2500))
    }

    func testMultibyteTextSurvivesByteFeeding() {
        XCTAssertEqual(messages("data: Grüße 👋\n\n"), [.init(event: "message", data: "Grüße 👋")])
    }
}
