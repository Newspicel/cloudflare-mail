import XCTest

/// What the composer refuses before the server has to: an address the server
/// would reject keeps Send disabled, and a forward sends only the original's
/// attachments the sender kept, through autosave and reopening the draft.
final class ComposeRulesUITests: LiveServerUITestCase {
    func testInvalidRecipientDisablesSend() throws {
        launchSignedIn()
        tap(app.toolbars.buttons["New Message"].firstMatch)
        XCTAssertTrue(app.navigationBars["New Message"].waitForExistence(timeout: 10))
        let send = app.navigationBars["New Message"].buttons["Send"]
        typeRecipient("bad@@address")
        let subjectField = app.textFields.element(boundBy: app.textFields.count - 1)
        tap(subjectField)
        subjectField.typeText("Invalid \(token)")
        XCTAssertFalse(send.isEnabled, "Send is enabled with bad@@address in To")
        attach("invalid-recipient")

        clear(app.textFields.firstMatch)
        typeRecipient(api.email)
        XCTAssertTrue(waitFor(5) { send.isEnabled }, "Send stayed disabled once the address was fixed")

        tap(app.navigationBars["New Message"].buttons["Cancel"])
        tap(app.buttons["Delete Draft"].firstMatch)
        XCTAssertTrue(waitGone(app.navigationBars["New Message"], 10), "composer stayed open")
    }

    func testForwardLeavesOutARemovedAttachment() throws {
        let subject = "Forward files \(token)"
        let kept = "keep-\(token).txt", dropped = "drop-\(token).txt"
        try api.inject(subject: subject, attachments: [kept, dropped])
        let threadId = try api.threadId(subject: subject)
        let original = ((try api.json("GET", "/api/threads/\(threadId)")["messages"] as? [[String: Any]]) ?? []).first?["id"] as? String ?? ""
        let attachments = (try api.json("GET", "/api/messages/\(original)/body")["attachments"] as? [[String: Any]]) ?? []
        let droppedId = attachments.first { $0["filename"] as? String == dropped }?["id"] as? String
        XCTAssertNotNil(droppedId, "the original lost its attachment: \(attachments)")
        let forward = "Fwd: \(subject)"
        let api = self.api!
        addTeardownBlock { try? Self.deleteDrafts(subject: forward, api: api) }
        launchSignedIn()

        open(subject)
        XCTAssertTrue(app.staticTexts["Body of \(subject)"].waitForExistence(timeout: 20), "conversation didn't open")
        app.buttons["Reply"].firstMatch.press(forDuration: 1.2)
        tap(app.buttons["Forward"].firstMatch)
        XCTAssertTrue(app.navigationBars["Forward"].waitForExistence(timeout: 10))
        let removeDropped = app.buttons["Remove \(dropped)"], removeKept = app.buttons["Remove \(kept)"]
        XCTAssertTrue(removeDropped.waitForExistence(timeout: 15), "forwarded attachments aren't listed")
        removeDropped.tap()
        XCTAssertTrue(waitGone(removeDropped, 5), "the removed attachment is still listed")
        XCTAssertTrue(removeKept.exists, "the kept attachment went too")
        typeRecipient(api.email)
        sleep(4)
        tap(app.navigationBars["Forward"].buttons["Cancel"])
        tap(app.buttons["Save Draft"].firstMatch)
        XCTAssertTrue(waitGone(app.navigationBars["Forward"], 10), "composer stayed open")
        let draft = try XCTUnwrap(waitForDraft(subject: forward), "no draft saved")
        XCTAssertEqual(draft["quoteOmitAttachmentIds"] as? [String], droppedId.map { [$0] }, "draft doesn't remember the removal")

        goBack()
        tap(app.navigationBars.buttons["Inbox"].firstMatch)
        tap(app.buttons["Drafts"].firstMatch)
        tap(app.staticTexts.matching(NSPredicate(format: "label == %@", forward)).firstMatch)
        XCTAssertTrue(app.navigationBars["Draft"].waitForExistence(timeout: 10))
        XCTAssertTrue(removeKept.waitForExistence(timeout: 15), "the reopened draft lost the kept attachment")
        XCTAssertFalse(removeDropped.exists, "the reopened draft brought the removed attachment back")
        attach("forward-draft")
        tap(app.navigationBars["Draft"].buttons["Send"])
        XCTAssertTrue(waitGone(app.navigationBars["Draft"], 15), "composer stayed open after Send")

        let sent = try XCTUnwrap(api.waitForSent(subject: forward), "forward not sent")
        let names = ((try api.json("GET", "/api/messages/\(sent)/body")["attachments"] as? [[String: Any]]) ?? [])
            .compactMap { $0["filename"] as? String }
        XCTAssertTrue(names.contains(kept), "the kept attachment wasn't forwarded: \(names)")
        XCTAssertFalse(names.contains(dropped), "the removed attachment was forwarded anyway: \(names)")
    }

    // ─── Helpers ────────────────────────────────────────────────────────────

    private func waitForDraft(subject: String) throws -> [String: Any]? {
        for _ in 0..<10 {
            if let draft = try Self.drafts(subject: subject, api: api).first { return draft }
            sleep(1)
        }
        return nil
    }

    nonisolated private static func drafts(subject: String, api: TestAPI) throws -> [[String: Any]] {
        let res = try api.json("GET", "/api/drafts?mailboxId=\(api.mailboxId)&limit=100")
        return ((res["drafts"] as? [[String: Any]]) ?? []).filter { $0["subject"] as? String == subject }
    }

    nonisolated private static func deleteDrafts(subject: String, api: TestAPI) throws {
        for draft in try drafts(subject: subject, api: api) {
            try api.request("DELETE", "/api/drafts/\(draft["id"] as? String ?? "")")
        }
    }
}
