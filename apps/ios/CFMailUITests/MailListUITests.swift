import XCTest

/// The thread list as one state machine: whatever was picked before, a list
/// shows everything that belongs in it, and mail that arrives while the app is
/// elsewhere (another mailbox, a conversation, the background, a dropped
/// stream) turns up without a restart. Mail is injected through wrangler dev's
/// email handler and a mailbox is made to classify through its local D1, so
/// these skip against a deployed server.
final class MailListUITests: LiveServerUITestCase {
    nonisolated(unsafe) private var other: (id: String, address: String) = ("", "")

    override func setUpWithError() throws {
        try super.setUpWithError()
        other = try api.otherMailbox()
        try api.classify(api.mailboxId, besides: other.id)
    }

    // ─── Categories ─────────────────────────────────────────────────────────

    /// A tab picked in a classifying inbox narrows that inbox and nothing
    /// else: not a mailbox without tabs, not the combined inbox, not Trash or
    /// a folder, and not the same inbox when it's opened again.
    func testCategoryTabNeverHidesMailOutsideItsInbox() throws {
        let receipt = "Receipt \(token)", promo = "Promo \(token)", plain = "Plain \(token)"
        let trashed = "Trashed \(token)", filed = "Filed \(token)"
        for subject in [trashed, filed, promo, receipt] { try api.inject(subject: subject) }
        try api.inject(subject: plain, to: other.address)
        for (category, subject) in [("promotion", promo), ("receipt", receipt), ("promotion", trashed), ("promotion", filed)] {
            try api.setCategory(category, subject: subject)
        }
        try api.trash(threadId: api.threadId(subject: trashed))
        let folder = try api.file(threadId: api.threadId(subject: filed), intoNewFolder: "Filed-\(token)")
        addTeardownBlock { [api] in _ = try? api?.request("DELETE", "/api/folders/\(folder)") }
        launchSignedIn()

        openMailbox(api.email)
        tap(app.buttons["Transactions"].firstMatch)
        XCTAssertTrue(threadRow(receipt).waitForExistence(timeout: 15), "Transactions lost its receipt")
        XCTAssertTrue(waitGone(threadRow(promo), 5), "Transactions still lists a promotion")

        openMailbox(other.address)
        assertListed([plain], "a mailbox without tabs")

        openAllMail()
        assertListed([receipt, promo, plain], "All Mail after a tab was picked in one inbox")

        switchView(from: "Inbox", to: "Trash")
        assertListed([trashed], "Trash")
        openSidebar()
        let folderRow = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Filed-\(token)")).firstMatch
        scrollTo(folderRow)
        tap(folderRow)
        assertListed([filed], "a folder")

        openAllMail()
        assertListed([receipt, promo, plain], "All Mail on the way back")
        openMailbox(api.email)
        assertListed([receipt, promo], "the classifying inbox opened again")
        attach("categories")
    }

    // ─── Live ───────────────────────────────────────────────────────────────

    func testNewMailForAnotherMailboxIsThereWhenItOpens() throws {
        launchSignedIn()
        openMailbox(other.address)
        sleep(3)
        let subject = "Elsewhere \(token)"
        try api.inject(subject: subject)
        sleep(3)
        openMailbox(api.email)
        assertListed([subject], "the mailbox the mail arrived in")
        openAllMail()
        assertListed([subject], "All Mail")
    }

    func testNewMailAppearsWhileAConversationIsOpen() throws {
        let first = "Open \(token)"
        try api.inject(subject: first)
        launchSignedIn()
        openAllMail()
        threadRow(first).tap()
        XCTAssertTrue(app.staticTexts["Body of \(first)"].waitForExistence(timeout: 20), "conversation didn't open")
        let arrived = "While reading \(token)"
        try api.inject(subject: arrived)
        sleep(4)
        goBack()
        assertListed([arrived], "the list behind an open conversation", timeout: 10)
    }

    func testNewMailAppearsAfterReturningFromTheBackground() throws {
        launchSignedIn()
        openAllMail()
        sleep(3)
        XCUIDevice.shared.press(.home)
        sleep(10)
        let subject = "Background \(token)"
        try api.inject(subject: subject)
        sleep(2)
        app.activate()
        assertListed([subject], "the list after coming back to the foreground", timeout: 15)
        // And the stream it came back with still delivers.
        let later = "Foreground \(token)"
        try api.inject(subject: later)
        assertListed([later], "the list after coming back, live", timeout: 15)
    }

    /// Mail delivered while the stream is down is never announced on it, so
    /// the reconnect has to catch up on its own.
    func testNewMailAppearsAfterTheStreamDrops() throws {
        let relay = try Relay(to: URL(string: api.server)!)
        addTeardownBlock { relay.stop() }
        launchSignedIn()
        openSidebar()
        tap(app.buttons["Settings"].firstMatch)
        let change = app.buttons["Change server…"]
        scrollTo(change)
        tap(change)
        signIn(server: relay.url)
        openAllMail()
        sleep(4)

        relay.cut(for: 5)
        let subject = "Dropped \(token)"
        try api.inject(subject: subject)
        assertListed([subject], "the list after the stream reconnected", timeout: 40)
        let later = "Reconnected \(token)"
        try api.inject(subject: later)
        assertListed([later], "the list on the reconnected stream", timeout: 15)
    }

    // ─── Switching ──────────────────────────────────────────────────────────

    func testRapidSwitchingEndsOnTheLastList() throws {
        let mine = "Mine \(token)", theirs = "Theirs \(token)"
        try api.inject(subject: mine)
        try api.inject(subject: theirs, to: other.address)
        launchSignedIn()
        for address in [api.email, other.address, api.email] {
            openSidebar()
            app.buttons.matching(NSPredicate(format: "label CONTAINS %@", address)).firstMatch.tap()
        }
        openAllMail()
        XCTAssertTrue(app.navigationBars["All Mail"].waitForExistence(timeout: 10), "not on All Mail")
        assertListed([mine, theirs], "All Mail after rapid switching")
        sleep(3)
        assertListed([mine, theirs], "All Mail once every load has landed")
        attach("rapid-switching")
    }

    // ─── Helpers ────────────────────────────────────────────────────────────

    private func openMailbox(_ address: String) {
        openSidebar()
        tap(app.buttons.matching(NSPredicate(format: "label CONTAINS %@", address)).firstMatch)
        XCTAssertTrue(app.descendants(matching: .any)["mail.list"].waitForExistence(timeout: 10))
    }

    private func openAllMail() {
        openSidebar()
        let row = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'All Mail'")).firstMatch
        // A folder further down may have left the sidebar scrolled past it.
        for _ in 0..<4 where !row.waitForExistence(timeout: 1) { app.collectionViews.firstMatch.swipeDown() }
        tap(row)
        XCTAssertTrue(app.descendants(matching: .any)["mail.list"].waitForExistence(timeout: 10))
    }

    private func switchView(from current: String, to view: String) {
        tap(app.navigationBars.buttons[current].firstMatch)
        tap(app.buttons[view].firstMatch)
    }

    private func assertListed(
        _ subjects: [String], _ place: String, timeout: TimeInterval = 15,
        file: StaticString = #filePath, line: UInt = #line
    ) {
        for subject in subjects where !threadRow(subject).waitForExistence(timeout: timeout) {
            attach("missing-\(subject)")
            XCTFail("\(subject) missing from \(place)", file: file, line: line)
        }
    }
}
