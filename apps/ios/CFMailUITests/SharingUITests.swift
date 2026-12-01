import XCTest

/// Shared mailboxes from both sides: a read-only member only looks and files
/// into their own folders (nothing they do changes what the others see), and
/// a manager shares by email whether or not the address has an account yet.
/// The read-only side needs a second account,
/// TEST_RUNNER_CFMAIL_TEST_READER_EMAIL / _PASSWORD, holding READ without
/// WRITE on a group mailbox the main account manages.
final class SharingUITests: LiveServerUITestCase {
    // ─── Read-only member ───────────────────────────────────────────────────

    func testReadOnlyMemberOnlyLooksAndFiles() throws {
        let env = ProcessInfo.processInfo.environment
        guard let email = env["CFMAIL_TEST_READER_EMAIL"], let password = env["CFMAIL_TEST_READER_PASSWORD"] else {
            throw XCTSkip("set CFMAIL_TEST_READER_EMAIL and _PASSWORD for a read-only member of a shared mailbox")
        }
        let reader = try TestAPI(server: api.server, email: email, password: password)
        let shared = try readOnlyMailbox(of: reader)
        let subject = "Read-only \(token)"
        try api.inject(subject: subject, to: shared.address)
        let threadId = try api.threadId(subject: subject, in: shared.id)
        XCTAssertGreaterThan(try unreadCount(threadId), 0, "fresh mail should start unread")
        let folderName = "RO-\(token)"
        let folder = try reader.json("POST", "/api/folders", json: ["name": folderName])["id"] as? String ?? ""
        addTeardownBlock { [reader] in _ = try? reader.request("DELETE", "/api/folders/\(folder)") }
        addTeardownBlock { @MainActor in self.leaveSignedOut() }

        launch(as: reader)
        let row = threadRow(subject)
        openShared(shared.address, row)

        // With nothing on the leading edge the swipe falls through to the
        // navigation's own back swipe.
        row.swipeRight()
        sleep(1)
        XCTAssertFalse(app.buttons["Read"].exists, "swipe offers Read to a read-only member")
        XCTAssertFalse(app.buttons["Unread"].exists, "swipe offers Unread to a read-only member")
        if !row.exists { openShared(shared.address, row) }
        row.swipeLeft()
        XCTAssertTrue(app.buttons["Move"].waitForExistence(timeout: 5), "swipe doesn't offer Move")
        XCTAssertFalse(app.buttons["Star"].exists, "swipe offers Star to a read-only member")
        XCTAssertFalse(app.buttons["Trash"].exists, "swipe offers Trash to a read-only member")
        attach("read-only-swipe")
        row.swipeRight()

        row.press(forDuration: 1.2)
        XCTAssertTrue(app.buttons["Move to Folder…"].waitForExistence(timeout: 5), "context menu doesn't offer filing")
        for action in ["Mark as Read", "Mark as Unread", "Star", "Move to Trash", "Report Spam"] {
            XCTAssertFalse(app.buttons[action].exists, "context menu offers \(action) to a read-only member")
        }
        attach("read-only-context-menu")
        dismissMenu(app.buttons["Move to Folder…"])

        // The first tap after a context menu can go to closing it.
        let body = app.staticTexts["Body of \(subject)"]
        for _ in 0..<2 where !body.exists {
            open(subject)
            _ = body.waitForExistence(timeout: 10)
        }
        XCTAssertTrue(body.exists, "conversation didn't open")
        XCTAssertTrue(app.buttons["Move"].waitForExistence(timeout: 5), "the reader doesn't offer Move")
        XCTAssertFalse(app.buttons["Move to Trash"].exists, "the reader offers Trash")
        tap(app.buttons.matching(NSPredicate(format: "label == 'More' AND identifier != 'message.expanded'")).firstMatch)
        XCTAssertTrue(app.buttons["Remind Me…"].waitForExistence(timeout: 5), "reader menu didn't open")
        for action in ["Star", "Unstar", "Mark as Unread", "Report Spam"] {
            XCTAssertFalse(app.buttons[action].exists, "the reader offers \(action) to a read-only member")
        }
        attach("read-only-reader")
        dismissMenu(app.buttons["Remind Me…"])
        sleep(3)
        assertNoErrorBanner("reading as a read-only member")
        XCTAssertGreaterThan(try unreadCount(threadId), 0, "opening it marked the conversation read for everyone")
        goBack()

        // Folders are the member's own: the edit-mode bar still files.
        tap(app.navigationBars.buttons["More"].firstMatch)
        tap(app.buttons["Select Messages"].firstMatch)
        tap(threadRow(subject))
        XCTAssertFalse(app.buttons["Mark"].exists, "the edit-mode bar offers Mark")
        XCTAssertFalse(app.buttons["Trash"].exists, "the edit-mode bar offers Trash")
        tap(app.buttons["Move"].firstMatch)
        tap(app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", folderName)).firstMatch)
        XCTAssertTrue(waitFor { (try? self.filed(threadId, in: folder, as: reader)) == true }, "filing didn't reach the server")
        assertNoErrorBanner("filing as a read-only member")
        XCTAssertGreaterThan(try unreadCount(threadId), 0, "filing changed the shared read state")
    }

    // ─── Invites ────────────────────────────────────────────────────────────

    func testInviteByEmailGrantsOrInvites() throws {
        let group = try managedGroup()
        let members = try memberIds(group.id)
        let directory = (try api.json("GET", "/api/users/directory")["users"] as? [[String: Any]]) ?? []
        guard let existing = directory.first(where: {
            let id = $0["id"] as? String ?? ""
            return !members.contains(id) && ($0["email"] as? String)?.lowercased() != api.email.lowercased()
        }), let existingId = existing["id"] as? String, let existingEmail = existing["email"] as? String
        else { throw XCTSkip("every account already shares \(group.address)") }
        let newcomer = "invitee-\(token.lowercased())@example.com"
        let api = self.api!
        addTeardownBlock {
            _ = try? api.request("DELETE", "/api/mailboxes/\(group.id)/members/\(existingId)")
            let invites = (try? api.json("GET", "/api/mailboxes/\(group.id)/invites")["invites"] as? [[String: Any]]) ?? []
            for invite in invites where invite["email"] as? String == newcomer {
                _ = try? api.request("DELETE", "/api/mailboxes/\(group.id)/invites/\(invite["id"] as? String ?? "")")
            }
        }

        launchSignedIn()
        openSidebar()
        tap(app.buttons["Settings"].firstMatch)
        let mailboxRow = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", group.address)).firstMatch
        scrollTo(mailboxRow)
        tap(mailboxRow)
        let sharing = app.buttons["Sharing"].firstMatch
        scrollTo(sharing)
        tap(sharing)

        invite(existingEmail.uppercased())
        XCTAssertTrue(app.staticTexts[existingEmail].waitForExistence(timeout: 15), "the new member isn't listed")
        XCTAssertTrue(waitFor { (try? self.memberIds(group.id).contains(existingId)) == true }, "no membership on the server")
        XCTAssertFalse(try inviteIds(group.id, email: existingEmail).count > 0, "an existing account was left an invite")

        invite(newcomer)
        XCTAssertTrue(app.staticTexts["Pending invites"].waitForExistence(timeout: 15), "no pending invites section")
        let pending = app.staticTexts[newcomer]
        XCTAssertTrue(pending.waitForExistence(timeout: 10), "the invite isn't listed")
        XCTAssertEqual(try inviteIds(group.id, email: newcomer).count, 1, "no invite on the server")
        assertNoErrorBanner("inviting by email")
        attach("invites")

        pending.swipeLeft()
        tap(app.buttons["Revoke"].firstMatch)
        XCTAssertTrue(waitGone(pending, 10), "the revoked invite is still listed")
        XCTAssertTrue(waitFor { (try? self.inviteIds(group.id, email: newcomer).isEmpty) == true }, "revoke didn't reach the server")
    }

    // ─── Helpers ────────────────────────────────────────────────────────────

    private func dismissMenu(_ item: XCUIElement) {
        for _ in 0..<3 where item.exists {
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.6)).tap()
            _ = waitGone(item, 3)
        }
    }

    private func openShared(_ address: String, _ row: XCUIElement) {
        openSidebar()
        tap(app.buttons.matching(NSPredicate(format: "label CONTAINS %@", address)).firstMatch)
        XCTAssertTrue(row.waitForExistence(timeout: 30), "the new mail isn't in \(address)")
    }

    private func invite(_ email: String) {
        tap(app.buttons["Invite by Email…"].firstMatch)
        let field = app.textFields["invite.email"]
        tap(field)
        field.typeText(email)
        let send = app.navigationBars["Invite by Email"].buttons["Invite"]
        XCTAssertTrue(waitFor(5) { send.isEnabled }, "Invite stayed disabled for \(email)")
        send.tap()
        XCTAssertTrue(waitGone(app.navigationBars["Invite by Email"], 15), "the invite sheet stayed open")
    }

    private func readOnlyMailbox(of reader: TestAPI) throws -> (id: String, address: String) {
        let theirs = (try reader.json("GET", "/api/mailboxes")["mailboxes"] as? [[String: Any]]) ?? []
        let mine = Set(((try api.json("GET", "/api/mailboxes")["mailboxes"] as? [[String: Any]]) ?? []).compactMap { $0["id"] as? String })
        guard let box = theirs.first(where: {
            let perms = $0["perms"] as? Int ?? 0
            return perms & 1 != 0 && perms & 2 == 0 && mine.contains($0["id"] as? String ?? "")
        }), let id = box["id"] as? String, let address = box["address"] as? String
        else { throw XCTSkip("the reader account holds no read-only share of a mailbox the main account has") }
        return (id, address)
    }

    private func managedGroup() throws -> (id: String, address: String) {
        let list = (try api.json("GET", "/api/mailboxes")["mailboxes"] as? [[String: Any]]) ?? []
        guard let box = list.first(where: { $0["type"] as? String == "group" && (($0["perms"] as? Int ?? 0) & 4) != 0 }),
              let id = box["id"] as? String, let address = box["address"] as? String
        else { throw XCTSkip("the account manages no group mailbox") }
        return (id, address)
    }

    private func unreadCount(_ threadId: String) throws -> Int {
        let thread = try api.json("GET", "/api/threads/\(threadId)")["thread"] as? [String: Any]
        return thread?["unreadCount"] as? Int ?? -1
    }

    private func filed(_ threadId: String, in folder: String, as account: TestAPI) throws -> Bool {
        let res = try account.json("GET", "/api/folders/\(folder)/threads?limit=100")
        return ((res["threads"] as? [[String: Any]]) ?? []).contains { $0["id"] as? String == threadId }
    }

    private func memberIds(_ mailbox: String) throws -> [String] {
        let res = try api.json("GET", "/api/mailboxes/\(mailbox)/members")
        return ((res["members"] as? [[String: Any]]) ?? []).compactMap { $0["userId"] as? String }
    }

    private func inviteIds(_ mailbox: String, email: String) throws -> [String] {
        let res = try api.json("GET", "/api/mailboxes/\(mailbox)/invites")
        return ((res["invites"] as? [[String: Any]]) ?? [])
            .filter { ($0["email"] as? String)?.lowercased() == email.lowercased() }
            .compactMap { $0["id"] as? String }
    }
}
