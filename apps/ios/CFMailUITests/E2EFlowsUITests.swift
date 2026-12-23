import CryptoKit
import XCTest

/// End-to-end flows against a running cfmail instance, driven through the UI
/// and checked against the API. Gated on the same variables as
/// MailFlowUITests (TEST_RUNNER_CFMAIL_TEST_SERVER / _EMAIL / _PASSWORD); without
/// them every test skips. Inbound mail is injected through wrangler dev's
/// local email handler, so the tests that need it skip on a deployed server.
final class E2EFlowsUITests: LiveServerUITestCase {
    // ─── Sign-in and cold start ─────────────────────────────────────────────

    func testColdStartRestoresSessionAndShowsRealSubject() throws {
        let subject = "Re: MiXeD Case Check \(token)"
        try api.inject(subject: subject)
        launchSignedIn()
        let row = threadRow("MiXeD Case Check \(token)")
        XCTAssertTrue(row.waitForExistence(timeout: 30), "thread row with the human subject is missing")
        XCTAssertFalse(threadRow("mixed case check \(token.lowercased())").exists, "row shows the lowercased match key")
        app.terminate()
        app.launch()
        XCTAssertFalse(app.textFields["signin.email"].waitForExistence(timeout: 8), "cold start asked to sign in again")
        XCTAssertTrue(threadRow("MiXeD Case Check \(token)").waitForExistence(timeout: 30), "list didn't come back after a cold start")
        attach("cold-start")
    }

    /// Sign-out is local first: the form is there at once, and a kill right
    /// after it can't bring the session back.
    func testSignOutIsImmediateAndFinal() throws {
        launchSignedIn()
        signOutInApp(within: 5)
        app.terminate()
        app.launch()
        XCTAssertTrue(app.textFields["signin.email"].waitForExistence(timeout: 20), "relaunch after sign-out isn't signed out")
        XCTAssertFalse(app.descendants(matching: .any)["mail.list"].exists, "relaunch after sign-out shows mail")
    }

    /// With the server out of reach nothing tells it, and the device is signed
    /// out all the same: a relaunch asks for a password, not for the server.
    func testSignOutOfflineIsFinal() throws {
        let relay = try Relay(to: URL(string: api.server)!)
        addTeardownBlock { relay.stop() }
        launchSignedIn()
        openSidebar()
        tap(app.buttons["Settings"].firstMatch)
        let change = app.buttons["Change server…"]
        scrollTo(change)
        tap(change)
        signIn(server: relay.url)
        relay.stop()
        signOutInApp(within: 5)
        app.terminate()
        app.launch()
        XCTAssertTrue(app.textFields["signin.email"].waitForExistence(timeout: 20), "relaunch after an offline sign-out isn't signed out")
        XCTAssertFalse(app.buttons["unreachable.retry"].exists, "relaunch after an offline sign-out still holds the session")
        tap(app.buttons["Change server"])
    }

    // ─── Realtime ───────────────────────────────────────────────────────────

    func testInboundMailAppearsLiveWithoutRefresh() throws {
        launchSignedIn()
        XCTAssertTrue(app.descendants(matching: .any)["mail.list"].waitForExistence(timeout: 30))
        // Let the event stream connect.
        sleep(4)
        let before = unreadSubtitle()
        XCTAssertFalse(before.isEmpty, "no unread subtitle to compare")
        let subject = "Live SSE \(token)"
        try api.inject(subject: subject)
        let row = threadRow(subject)
        XCTAssertTrue(row.waitForExistence(timeout: 25), "pushed message never appeared without a refresh")
        XCTAssertTrue(waitFor { self.unreadSubtitle() != before }, "unread count stayed at \(before)")
        attach("live-update")
    }

    // ─── Reading ────────────────────────────────────────────────────────────

    func testHTMLAndCalendarBodiesLoad() throws {
        let html = "HTML body \(token)"
        try api.inject(subject: html,
                       body: "<html><body><h1>Hello</h1><p>Rendered paragraph \(token)</p></body></html>",
                       contentType: "text/html; charset=utf-8")
        let tzid = "TZID invite \(token)"
        try api.inject(subject: tzid, multipartCalendar: Self.ics(summary: tzid, allDay: false))
        let allDay = "All-day invite \(token)"
        try api.inject(subject: allDay, multipartCalendar: Self.ics(summary: allDay, allDay: true))
        launchSignedIn()

        open(html)
        XCTAssertTrue(app.webViews.firstMatch.waitForExistence(timeout: 20), "HTML body didn't render")
        // An all-digit token is turned into a phone link, so match the words.
        let paragraph = app.webViews.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Rendered paragraph'")).firstMatch
        XCTAssertTrue(paragraph.waitForExistence(timeout: 15), "HTML body text missing")
        XCTAssertTrue(waitFor { paragraph.frame.maxY <= self.app.webViews.firstMatch.frame.maxY + 1 },
                      "HTML body clipped: the view is shorter than its content")
        attach("html")
        goBack()

        for subject in [tzid, allDay] {
            open(subject)
            // The banner title is the event summary; the plain part is the body.
            XCTAssertTrue(app.staticTexts["Invite body \(subject)"].waitForExistence(timeout: 20),
                          "body of \(subject) never loaded")
            XCTAssertFalse(app.staticTexts["Couldn't load this message."].exists)
            attach(subject)
            goBack()
        }
    }

    // ─── Organising ─────────────────────────────────────────────────────────

    func testCreateLabelFolderAndRule() throws {
        let labelName = "L-\(token)", folderName = "F-\(token)", ruleName = "R-\(token)"
        let api = self.api!
        addTeardownBlock { api.remove(label: labelName, folder: folderName, rule: ruleName) }
        launchSignedIn()
        openSidebar()

        // Label, from the sidebar's Labels screen, below the folders.
        scrollTo(app.buttons["Labels"])
        tap(app.buttons["Labels"])
        // The picker's label carries its value: "Mailbox, <address>".
        let mailboxPicker = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Mailbox, '")).firstMatch
        if mailboxPicker.waitForExistence(timeout: 5) {
            mailboxPicker.tap()
            tap(app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", api.email)).firstMatch)
        }
        let labelField = app.textFields["Name"].firstMatch
        scrollTo(labelField)
        tap(labelField)
        labelField.typeText(labelName)
        tap(app.buttons["Create"].firstMatch)
        XCTAssertTrue(app.staticTexts[labelName].waitForExistence(timeout: 10), "new label not listed")
        assertNoErrorBanner("creating a label")
        XCTAssertTrue(try api.labels().contains(labelName), "label not on the server")
        goBack()

        // Folder, from the sidebar's plus.
        tap(app.buttons["New Folder"].firstMatch)
        let folderField = app.alerts.textFields.firstMatch
        tap(folderField)
        folderField.typeText(folderName)
        tap(app.alerts.buttons["Create"])
        XCTAssertTrue(app.buttons[folderName].waitForExistence(timeout: 10)
                      || app.staticTexts[folderName].waitForExistence(timeout: 2), "new folder not in the sidebar")
        assertNoErrorBanner("creating a folder")
        XCTAssertTrue(try api.folders().contains(folderName), "folder not on the server")

        // Rule, from the mailbox's settings.
        openMailboxSettings()
        scrollTo(app.buttons["Rules"])
        tap(app.buttons["Rules"])
        tap(app.buttons["New rule"])
        let nameField = app.textFields["What does this rule do?"]
        tap(nameField)
        nameField.typeText(ruleName)
        let value = app.textFields["Value"].firstMatch
        tap(value)
        value.typeText("nobody-\(token)@example.com")
        tap(app.navigationBars["New rule"].buttons["Save"])
        // A new rule is offered for the mail already there; nothing matches this one.
        let offer = app.navigationBars["Run on existing mail"]
        XCTAssertTrue(offer.waitForExistence(timeout: 10), "new rule not offered for existing mail")
        let count = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'None of '")).firstMatch
        XCTAssertTrue(count.waitForExistence(timeout: 20), "existing mail never counted")
        XCTAssertFalse(offer.buttons["Run"].isEnabled, "nothing to run on")
        attach("rule-offer")
        tap(offer.buttons["Cancel"])
        XCTAssertTrue(app.navigationBars["Rules"].waitForExistence(timeout: 10), "rule editor didn't close")
        assertNoErrorBanner("creating a rule")
        XCTAssertTrue(app.staticTexts[ruleName].waitForExistence(timeout: 10), "new rule not listed")
        XCTAssertTrue(try api.rules().contains(ruleName), "rule not on the server")
        attach("rule-created")
    }

    // ─── Settings ───────────────────────────────────────────────────────────

    func testMailboxSettingSavesAndSignatureClears() throws {
        let original = try api.settings()
        let api = self.api!
        let originalSignature = original["signature"] as? String
        let originalName = original["displayName"] as? String
        addTeardownBlock {
            try? api.patchSettings([
                "signature": originalSignature as Any? ?? NSNull(), "displayName": originalName as Any? ?? NSNull(),
            ])
        }
        try api.patchSettings(["signature": "Sig \(token)"])
        launchSignedIn()
        openSidebar()
        openMailboxSettings()

        let display = app.textFields["Display name"]
        XCTAssertTrue(display.waitForExistence(timeout: 10))
        clear(display)
        display.typeText("Alice \(token)")
        tap(app.navigationBars.buttons["Save"])
        XCTAssertTrue(app.staticTexts["Saved."].waitForExistence(timeout: 10), "no saved confirmation")
        assertNoErrorBanner("saving the display name")
        XCTAssertEqual(display.value as? String, "Alice \(token)", "display name snapped back")
        XCTAssertEqual(try api.settings()["displayName"] as? String, "Alice \(token)")

        let signature = app.textFields.matching(NSPredicate(format: "value BEGINSWITH %@", "Sig \(token)")).firstMatch
        XCTAssertTrue(signature.waitForExistence(timeout: 5), "signature field not showing the stored signature")
        clear(signature)
        tap(app.navigationBars.buttons["Save"])
        sleep(2)
        assertNoErrorBanner("clearing the signature")
        XCTAssertFalse(app.textFields.matching(NSPredicate(format: "value BEGINSWITH %@", "Sig \(token)")).firstMatch.exists,
                       "cleared signature snapped back")
        let stored = try api.settings()["signature"]
        XCTAssertTrue(stored == nil || stored is NSNull || (stored as? String)?.isEmpty == true,
                      "signature not cleared on the server: \(String(describing: stored))")
        attach("settings-saved")
    }

    func testAppPreferenceKeepsWebOnlyKeys() throws {
        let templates: [[String: Any]] = [["id": "t-\(token)", "name": "Thanks", "body": "Thanks {{name}}"]]
        try api.setPreferences(["templates": templates, "sendShortcut": true, "replyAllDefault": false, "mapProvider": "apple"])
        launchSignedIn()
        openSidebar()
        tap(app.buttons["Settings"].firstMatch)
        let toggle = app.switches["Reply all by default"]
        scrollTo(toggle)
        XCTAssertTrue(toggle.waitForExistence(timeout: 10))
        toggle.switches.firstMatch.exists ? toggle.switches.firstMatch.tap() : toggle.tap()

        XCTAssertTrue(waitFor { ((try? self.api.preferences()["replyAllDefault"]) as? Bool) == true },
                      "reply-all preference never saved")
        let prefs = try api.preferences()
        XCTAssertEqual(prefs["sendShortcut"] as? Bool, true, "sendShortcut dropped: \(prefs)")
        XCTAssertEqual((prefs["templates"] as? [[String: Any]])?.first?["id"] as? String, "t-\(token)", "templates dropped: \(prefs)")
        XCTAssertEqual(prefs["mapProvider"] as? String, "apple", "mapProvider dropped: \(prefs)")
        attach("prefs")
    }

    /// A web edit made while the app is open must survive the app's next
    /// preference write: the app sends only the key it changed.
    func testPreferenceWriteKeepsConcurrentWebEdit() throws {
        try api.setPreferences(["autoMarkRead": true])
        launchSignedIn()
        openSidebar()
        tap(app.buttons["Settings"].firstMatch)
        let toggle = app.switches["Mark read when opened"]
        scrollTo(toggle)
        XCTAssertTrue(toggle.waitForExistence(timeout: 10))
        // "The web app" saves a template while the phone sits on Settings.
        try api.setPreferences(["templates": [["id": "web-\(token)", "name": "Web", "body": "from the web"]]])
        sleep(2)
        toggle.switches.firstMatch.exists ? toggle.switches.firstMatch.tap() : toggle.tap()
        XCTAssertTrue(waitFor { ((try? self.api.preferences()["autoMarkRead"]) as? Bool) == false },
                      "toggle never saved")
        let prefs = try api.preferences()
        let ids = ((prefs["templates"] as? [[String: Any]]) ?? []).compactMap { $0["id"] as? String }
        XCTAssertTrue(ids.contains("web-\(token)"), "the app's write dropped the web's template: \(prefs)")
        try api.setPreferences(["autoMarkRead": true])
    }

    // ─── Compose ────────────────────────────────────────────────────────────

    func testComposeSendAndReplyWithSingleSignature() throws {
        let sig = "Sig \(token)"
        let original = try api.settings()["signature"] as? String
        let api = self.api!
        addTeardownBlock { try? api.patchSettings(["signature": original as Any? ?? NSNull()]) }
        try api.patchSettings(["signature": sig])
        let subject = "Reply target \(token)"
        try api.inject(subject: subject, body: "Please reply \(token)")
        launchSignedIn()

        // New message.
        tap(app.toolbars.buttons["New Message"].firstMatch)
        XCTAssertTrue(app.navigationBars["New Message"].waitForExistence(timeout: 10))
        typeRecipient("bob@e2e.test")
        let subjectField = app.textFields.element(boundBy: app.textFields.count - 1)
        let subj = app.descendants(matching: .any).matching(NSPredicate(format: "label == 'Subject:'")).firstMatch
        _ = subj
        tap(subjectField)
        subjectField.typeText("New from iOS \(token)")
        let body = app.textViews.firstMatch
        tap(body)
        body.typeText("Body text \(token)")
        attach("compose-new")
        tap(app.navigationBars["New Message"].buttons["Send"])
        XCTAssertFalse(app.navigationBars["New Message"].waitForExistence(timeout: 1) && !waitGone(app.navigationBars["New Message"], 15),
                       "composer stayed open after Send")
        let sent = try api.waitForSent(subject: "New from iOS \(token)")
        XCTAssertNotNil(sent, "sent message not found via search")

        // Reply.
        open(subject)
        let reply = app.toolbars.buttons["Reply"].firstMatch
        tap(reply)
        XCTAssertTrue(app.navigationBars["Reply"].waitForExistence(timeout: 10))
        sleep(2)
        attach("compose-reply")
        let sigShown = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", sig))
        XCTAssertLessThanOrEqual(sigShown.count, 1, "signature shown more than once in the reply composer")
        let replyBody = app.textViews.firstMatch
        tap(replyBody)
        replyBody.typeText("Reply text \(token)")
        let editorText = (replyBody.value as? String) ?? ""
        XCTAssertFalse(editorText.contains(sig), "signature is in the editable body as well: \(editorText)")
        tap(app.navigationBars["Reply"].buttons["Send"])
        _ = waitGone(app.navigationBars["Reply"], 15)
        let replied = try api.waitForSent(subject: "Re: \(subject)")
        XCTAssertNotNil(replied, "reply not found")
        if let replied {
            // The text/plain part alone; the HTML alternative carries its own copy.
            let raw = try api.messageText(replied)
            let text = raw.components(separatedBy: "Content-Type: text/html").first ?? raw
            XCTAssertEqual(text.components(separatedBy: sig).count - 1, 1, "signature count in sent reply != 1:\n\(text)")
        }
    }

    // ─── Triage ─────────────────────────────────────────────────────────────

    func testStarTrashUndoAndEmptyTrash() throws {
        let subject = "Triage \(token)"
        try api.inject(subject: subject)
        launchSignedIn()
        let row = threadRow(subject)
        XCTAssertTrue(row.waitForExistence(timeout: 30))

        row.swipeLeft()
        tap(app.buttons["Star"].firstMatch)
        XCTAssertTrue(waitFor { (try? self.api.threadStarred(subject: subject)) == true }, "star didn't reach the server")
        row.swipeLeft()
        tap(app.buttons["Star"].firstMatch)
        XCTAssertTrue(waitFor { (try? self.api.threadStarred(subject: subject)) == false }, "unstar didn't reach the server")

        row.swipeLeft()
        tap(app.buttons["Trash"].firstMatch)
        let undo = app.buttons["Undo"].firstMatch
        XCTAssertTrue(undo.waitForExistence(timeout: 5), "no undo offered after trashing")
        undo.tap()
        XCTAssertTrue(threadRow(subject).waitForExistence(timeout: 10), "undo didn't bring the thread back")
        XCTAssertTrue(waitFor { (try? self.api.threadTrashed(subject: subject)) == false }, "undo didn't restore on the server")

        threadRow(subject).swipeLeft()
        tap(app.buttons["Trash"].firstMatch)
        XCTAssertTrue(waitFor { (try? self.api.threadTrashed(subject: subject)) == true }, "trash didn't reach the server")

        // Trash view, then Empty Trash.
        tap(app.navigationBars.buttons["Inbox"].firstMatch)
        tap(app.buttons["Trash"].firstMatch)
        XCTAssertTrue(threadRow(subject).waitForExistence(timeout: 15), "trashed thread not in Trash")
        tap(app.navigationBars.buttons["More"].firstMatch)
        tap(app.buttons["Empty Trash"].firstMatch)
        tap(app.buttons["Delete Permanently"].firstMatch)
        XCTAssertTrue(waitGone(threadRow(subject), 15), "Trash not emptied in the list")
        assertNoErrorBanner("emptying the trash")
        XCTAssertTrue(waitFor { (try? self.api.threadExists(subject: subject)) == false }, "thread survived Empty Trash")
        attach("empty-trash")
    }

    // ─── Search ─────────────────────────────────────────────────────────────

    func testSearchWithDateFilter() throws {
        let subject = "Searchable \(token)"
        try api.inject(subject: subject)
        launchSignedIn()
        let field = app.searchFields["Search mail"]
        tap(field)
        field.typeText(token)
        XCTAssertTrue(app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", subject)).firstMatch
            .waitForExistence(timeout: 15), "search didn't find the message")
        // Submitting the query drops the keyboard, uncovering Filters in the bottom bar.
        field.typeText("\n")
        sleep(1)
        attach("search-submitted")
        tap(app.buttons["Filters"].firstMatch)
        tap(app.switches["After"].firstMatch)
        tap(app.navigationBars["Filters"].buttons["Apply"])
        sleep(3)
        assertNoErrorBanner("searching with a date filter")
        attach("search-date")
        XCTAssertTrue(app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", subject)).firstMatch
            .waitForExistence(timeout: 15), "after-date filter (30 days back) dropped today's message")
    }

    // ─── Attachments ────────────────────────────────────────────────────────

    /// Needs a file with a non-ASCII name in the simulator's "On My iPhone"
    /// (the test runner can't put one there itself); name it in
    /// TEST_RUNNER_CFMAIL_TEST_FILES_ATTACHMENT.
    func testAttachmentWithNonASCIIFilename() throws {
        guard let name = ProcessInfo.processInfo.environment["CFMAIL_TEST_FILES_ATTACHMENT"] else {
            throw XCTSkip("set CFMAIL_TEST_FILES_ATTACHMENT to a file in On My iPhone")
        }
        launchSignedIn()
        tap(app.toolbars.buttons["New Message"].firstMatch)
        XCTAssertTrue(app.navigationBars["New Message"].waitForExistence(timeout: 10))
        typeRecipient("bob@e2e.test")
        let subjectField = app.textFields.element(boundBy: app.textFields.count - 1)
        tap(subjectField)
        subjectField.typeText("Attachment \(token)")
        tap(app.buttons["paperclip"].firstMatch)
        let browse = app.buttons["Browse"].firstMatch
        if browse.waitForExistence(timeout: 5) { browse.tap() }
        let onDevice = app.staticTexts["On My iPhone"].firstMatch
        if onDevice.waitForExistence(timeout: 5) { onDevice.tap() }
        let stem = (name as NSString).deletingPathExtension
        let fileCell = app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH %@", stem)).firstMatch
        XCTAssertTrue(fileCell.waitForExistence(timeout: 10), "file not offered by the picker")
        fileCell.tap()
        // The importer allows several files, so a tap selects and Open confirms.
        let openButton = app.buttons["Open"].firstMatch
        if openButton.waitForExistence(timeout: 5) { openButton.tap() }
        let chosen = app.staticTexts[name]
        XCTAssertTrue(chosen.waitForExistence(timeout: 20), "attachment not listed with its own name")
        assertNoErrorBanner("uploading the attachment")
        attach("attachment")
        tap(app.navigationBars["New Message"].buttons["Send"])
        _ = waitGone(app.navigationBars["New Message"], 15)
        let sent = try api.waitForSent(subject: "Attachment \(token)")
        XCTAssertNotNil(sent, "message with attachment not sent")
        if let sent {
            let body = try api.json("GET", "/api/messages/\(sent)/body")
            let names = ((body["attachments"] as? [[String: Any]]) ?? []).compactMap { $0["filename"] as? String }
            XCTAssertTrue(names.contains(name), "server stored \(names), expected \(name)")
        }
    }

    private static func ics(summary: String, allDay: Bool) -> String {
        let day = Calendar(identifier: .gregorian).date(byAdding: .day, value: 3, to: .now)!
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = TimeZone(identifier: "UTC")
        f.dateFormat = "yyyyMMdd"
        let d = f.string(from: day)
        let next = f.string(from: day.addingTimeInterval(86_400))
        let times = allDay
            ? "DTSTART;VALUE=DATE:\(d)\r\nDTEND;VALUE=DATE:\(next)"
            : "DTSTART;TZID=Europe/Berlin:\(d)T100000\r\nDTEND;TZID=Europe/Berlin:\(d)T110000"
        return [
            "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//e2e//EN", "METHOD:REQUEST",
            "BEGIN:VTIMEZONE", "TZID:Europe/Berlin",
            "BEGIN:STANDARD", "DTSTART:19701025T030000", "TZOFFSETFROM:+0200", "TZOFFSETTO:+0100",
            "RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU", "END:STANDARD", "END:VTIMEZONE",
            "BEGIN:VEVENT", "UID:\(UUID().uuidString)@e2e.test", "DTSTAMP:20261201T120000Z", times,
            "SUMMARY:\(summary)", "ORGANIZER;CN=Erin:mailto:erin@example.com",
            "ATTENDEE;CN=Alice:mailto:alice@e2e.test", "END:VEVENT", "END:VCALENDAR",
        ].joined(separator: "\r\n")
    }
}

/// A cookie-holding client for the same account, used to set up and verify.
final class TestAPI: @unchecked Sendable {
    let server: String
    let email: String
    let password: String
    private let session: URLSession
    private(set) var mailboxId = ""
    private var cookies: [String: String] = [:]

    init(server: String, email: String, password: String, totpSecret: String? = nil) throws {
        self.server = server.hasSuffix("/") ? String(server.dropLast()) : server
        self.email = email
        self.password = password
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.httpCookieStorage = nil
        session = URLSession(configuration: config)
        // Sign-in is rate limited per client address, which every user of a
        // shared dev instance counts against: wait out the window.
        var signIn: [String: Any] = [:]
        for attempt in 1...6 {
            do {
                signIn = try json("POST", "/api/auth/sign-in/email", json: ["email": email, "password": password])
                break
            } catch let error as NSError where error.domain == "TestAPI" && error.code == 429 && attempt < 6 {
                Thread.sleep(forTimeInterval: 15)
            }
        }
        if signIn["twoFactorRedirect"] as? Bool == true {
            guard let totpSecret else { throw XCTSkip("the account asks for a second factor; set CFMAIL_TEST_TOTP_SECRET") }
            try request("POST", "/api/auth/two-factor/verify-totp", json: ["code": Self.totpCode(secret: totpSecret)])
        }
        let boxes = try json("GET", "/api/mailboxes")
        let list = (boxes["mailboxes"] as? [[String: Any]]) ?? []
        guard let mine = list.first(where: { ($0["address"] as? String)?.lowercased() == email.lowercased() }),
              let id = mine["id"] as? String
        else { throw XCTSkip("the account has no mailbox at its own address") }
        mailboxId = id
    }

    @discardableResult
    func request(_ method: String, _ path: String, json body: Any? = nil, raw: Data? = nil) throws -> (Int, Data) {
        var req = URLRequest(url: URL(string: server + path)!)
        req.httpMethod = method
        req.setValue(server, forHTTPHeaderField: "Origin")
        if !cookies.isEmpty {
            req.setValue(cookies.map { "\($0.key)=\($0.value)" }.joined(separator: "; "), forHTTPHeaderField: "Cookie")
        }
        if let body {
            req.httpBody = try JSONSerialization.data(withJSONObject: body)
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        } else if let raw {
            req.httpBody = raw
        }
        let box = ResponseBox()
        let done = DispatchSemaphore(value: 0)
        session.dataTask(with: req) { data, response, error in
            box.error = error
            box.response = response as? HTTPURLResponse
            box.data = data ?? Data()
            done.signal()
        }.resume()
        done.wait()
        if let failure = box.error { throw failure }
        let result: (Int, Data)? = (box.response?.statusCode ?? 0, box.data)
        if let response = box.response, let url = response.url {
            let fields = response.allHeaderFields as? [String: String] ?? [:]
            // Only the session token: the signed session_data cache would serve
            // /api/me up to 60s stale, and these checks read back fresh writes.
            for cookie in HTTPCookie.cookies(withResponseHeaderFields: fields, for: url)
            where !cookie.name.hasSuffix("session_data") {
                cookies[cookie.name] = cookie.value
            }
        }
        guard let result, (200..<300).contains(result.0) else {
            throw NSError(domain: "TestAPI", code: result?.0 ?? -1, userInfo: [
                NSLocalizedDescriptionKey: "\(method) \(path) → \(result?.0 ?? -1): \(String(decoding: result?.1 ?? Data(), as: UTF8.self))",
            ])
        }
        return result
    }

    func json(_ method: String, _ path: String, json body: Any? = nil) throws -> [String: Any] {
        let (_, data) = try request(method, path, json: body)
        return (try JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
    }

    /// Delivers a message to the account's own address through wrangler dev's
    /// email handler, and returns its Message-ID for a reply to thread onto.
    @discardableResult
    func inject(subject: String, body: String? = nil, contentType: String = "text/plain; charset=utf-8",
                multipartCalendar ics: String? = nil, from: String = "sender@example.com",
                fromName: String = "Test Sender", inReplyTo: String? = nil, to: String? = nil,
                attachments: [String] = []) throws -> String {
        let to = to ?? email
        let id = "<\(UUID().uuidString)@example.com>"
        var headers = [
            "From: \(fromName) <\(from)>", "To: \(to)", "Subject: \(subject)",
            "Message-ID: \(id)", "Date: \(Self.rfc822(.now))", "MIME-Version: 1.0",
        ]
        if let inReplyTo { headers += ["In-Reply-To: \(inReplyTo)", "References: \(inReplyTo)"] }
        let content: String
        if let ics {
            let boundary = "b-\(UUID().uuidString)"
            headers.append("Content-Type: multipart/alternative; boundary=\"\(boundary)\"")
            content = [
                "--\(boundary)", "Content-Type: text/plain; charset=utf-8", "", "Invite body \(subject)", "",
                "--\(boundary)", "Content-Type: text/calendar; charset=utf-8; method=REQUEST", "", ics, "",
                "--\(boundary)--", "",
            ].joined(separator: "\r\n")
        } else if !attachments.isEmpty {
            let boundary = "b-\(UUID().uuidString)"
            headers.append("Content-Type: multipart/mixed; boundary=\"\(boundary)\"")
            var parts = ["--\(boundary)", "Content-Type: \(contentType)", "", body ?? "Body of \(subject)", ""]
            for name in attachments {
                parts += [
                    "--\(boundary)", "Content-Type: text/plain; name=\"\(name)\"",
                    "Content-Disposition: attachment; filename=\"\(name)\"", "Content-Transfer-Encoding: base64", "",
                    Data("Contents of \(name)\n".utf8).base64EncodedString(), "",
                ]
            }
            content = (parts + ["--\(boundary)--", ""]).joined(separator: "\r\n")
        } else {
            headers.append("Content-Type: \(contentType)")
            content = (body ?? "Body of \(subject)") + "\r\n"
        }
        let raw = (headers.joined(separator: "\r\n") + "\r\n\r\n" + content).data(using: .utf8)!
        let q = "from=\(from)&to=\(to)".addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed)!
        do {
            try request("POST", "/cdn-cgi/handler/email?\(q)", raw: raw)
        } catch let error as NSError where error.code == 404 {
            throw XCTSkip("no local email handler (needs wrangler dev)")
        }
        return id
    }

    /// Removes, by name, what a test created; whatever isn't there is skipped.
    func remove(label: String, folder: String, rule: String) {
        func id(_ path: String, _ key: String, _ name: String) -> String? {
            ((try? json("GET", path)[key] as? [[String: Any]]) ?? nil)?
                .first { $0["name"] as? String == name }?["id"] as? String
        }
        if let id = id("/api/labels?mailboxId=\(mailboxId)", "labels", label) { _ = try? request("DELETE", "/api/labels/\(id)") }
        if let id = id("/api/folders", "folders", folder) { _ = try? request("DELETE", "/api/folders/\(id)") }
        if let id = id("/api/rules?mailboxId=\(mailboxId)", "rules", rule) { _ = try? request("DELETE", "/api/rules/\(id)") }
    }

    func labels() throws -> [String] {
        let res = try json("GET", "/api/labels?mailboxId=\(mailboxId)")
        return ((res["labels"] as? [[String: Any]]) ?? []).compactMap { $0["name"] as? String }
    }

    func folders() throws -> [String] {
        let res = try json("GET", "/api/folders")
        return ((res["folders"] as? [[String: Any]]) ?? []).compactMap { $0["name"] as? String }
    }

    func rules() throws -> [String] {
        let res = try json("GET", "/api/rules?mailboxId=\(mailboxId)")
        return ((res["rules"] as? [[String: Any]]) ?? []).compactMap { $0["name"] as? String }
    }

    func settings() throws -> [String: Any] {
        let res = try json("GET", "/api/mailboxes/\(mailboxId)/settings")
        return (res["settings"] as? [String: Any]) ?? res
    }

    func patchSettings(_ patch: [String: Any]) throws {
        try request("PATCH", "/api/mailboxes/\(mailboxId)/settings", json: patch)
    }

    func preferences() throws -> [String: Any] {
        let me = try json("GET", "/api/me")
        let raw = ((me["user"] as? [String: Any])?["preferences"] as? String) ?? "{}"
        return (try JSONSerialization.jsonObject(with: Data(raw.utf8)) as? [String: Any]) ?? [:]
    }

    func setPreferences(_ merge: [String: Any]) throws {
        var prefs = try preferences()
        for (k, v) in merge { prefs[k] = v }
        let raw = String(decoding: try JSONSerialization.data(withJSONObject: prefs), as: UTF8.self)
        try request("POST", "/api/auth/update-user", json: ["preferences": raw])
    }

    private func thread(subject: String, view: String = "all", in mailbox: String? = nil) throws -> [String: Any]? {
        for v in [view, "trash"] {
            let res = try json("GET", "/api/threads?mailboxId=\(mailbox ?? mailboxId)&view=\(v)&limit=100")
            if let t = ((res["threads"] as? [[String: Any]]) ?? []).first(where: { ($0["subject"] as? String) == subject }) {
                return t
            }
        }
        return nil
    }

    func threadExists(subject: String) throws -> Bool { try thread(subject: subject) != nil }

    func threadId(subject: String, in mailbox: String? = nil) throws -> String {
        guard let id = try thread(subject: subject, in: mailbox)?["id"] as? String else {
            throw NSError(domain: "TestAPI", code: 0, userInfo: [NSLocalizedDescriptionKey: "no thread \(subject)"])
        }
        return id
    }

    /// Another mailbox the account can write to, for the views that span several.
    func otherMailbox() throws -> (id: String, address: String) {
        let list = (try json("GET", "/api/mailboxes")["mailboxes"] as? [[String: Any]]) ?? []
        guard let other = list.first(where: {
            $0["id"] as? String != mailboxId && (($0["perms"] as? Int ?? 0) & 2) != 0
                && ["personal", "group"].contains($0["type"] as? String ?? "")
        }), let id = other["id"] as? String, let address = other["address"] as? String
        else { throw XCTSkip("the account has no second mailbox") }
        return (id, address)
    }

    func trash(threadId: String) throws {
        try request("PATCH", "/api/threads/\(threadId)", json: ["trashed": true])
    }

    /// Returns the new folder's id.
    func file(threadId: String, intoNewFolder name: String) throws -> String {
        let folder = try json("POST", "/api/folders", json: ["name": name])
        guard let id = folder["id"] as? String else { throw XCTSkip("folder create returned no id") }
        try request("POST", "/api/folders/\(id)/threads", json: ["threadIds": [threadId]])
        return id
    }

    /// Runs SQL against wrangler dev's local D1, for state no route sets.
    func sql(_ statement: String) throws {
        let databases: [String: Any]
        do {
            databases = try json("GET", "/cdn-cgi/local/explorer/api/d1/database")
        } catch {
            throw XCTSkip("no local D1 explorer (needs wrangler dev)")
        }
        guard let uuid = ((databases["result"] as? [[String: Any]])?.first)?["uuid"] as? String
        else { throw XCTSkip("no local D1 database") }
        try request("POST", "/cdn-cgi/local/explorer/api/d1/database/\(uuid)/raw", json: ["sql": statement])
    }

    /// Makes a mailbox one that classifies mail, the way AI features would,
    /// with its budget spent so delivery never calls the real model; the
    /// other mailbox is made one that doesn't.
    func classify(_ mailbox: String, besides other: String) throws {
        try sql("UPDATE mailbox SET ai_features = 1, ai_token_cap = 1 WHERE id = '\(mailbox)'")
        try sql("UPDATE mailbox SET ai_features = 0 WHERE id = '\(other)'")
        try sql("""
            INSERT INTO mailbox_ai_usage (mailbox_id, period, calls, tokens_in, tokens_out)
            VALUES ('\(mailbox)', strftime('%Y-%m', 'now'), 0, 10, 0)
            ON CONFLICT (mailbox_id) DO UPDATE SET period = excluded.period, tokens_in = 10
            """)
    }

    func setCategory(_ category: String, subject: String) throws {
        try sql("UPDATE thread SET ai_category = '\(category)' WHERE mailbox_id = '\(mailboxId)' AND subject = '\(subject)'")
    }

    func threadTrashed(subject: String) throws -> Bool {
        let t = try thread(subject: subject)
        return (t?["trashed"] as? Bool) == true || (t?["trashed"] as? Int) == 1
    }

    func threadStarred(subject: String) throws -> Bool {
        let res = try json("GET", "/api/threads?mailboxId=\(mailboxId)&view=marked&limit=100")
        return ((res["threads"] as? [[String: Any]]) ?? []).contains { ($0["subject"] as? String) == subject }
    }

    /// The id of an outgoing message with that subject, polled for a while.
    func waitForSent(subject: String) throws -> String? {
        for _ in 0..<15 {
            let res = try json("GET", "/api/threads?mailboxId=\(mailboxId)&view=sent&limit=100")
            if let t = ((res["threads"] as? [[String: Any]]) ?? []).first(where: {
                ($0["subject"] as? String) == subject || ($0["subjectNorm"] as? String) == subject.lowercased()
                    || (($0["subject"] as? String).map { subject.hasSuffix($0) } ?? false)
            }), let tid = t["id"] as? String {
                let detail = try json("GET", "/api/threads/\(tid)")
                let msgs = (detail["messages"] as? [[String: Any]]) ?? []
                if let m = msgs.last(where: { ($0["direction"] as? String) == "out" && ($0["subject"] as? String) == subject }),
                   let id = m["id"] as? String { return id }
            }
            Thread.sleep(forTimeInterval: 1)
        }
        return nil
    }

    func messageText(_ id: String) throws -> String {
        let (_, data) = try request("GET", "/api/messages/\(id)/raw")
        return String(decoding: data, as: UTF8.self)
    }

    /// RFC 6238, 30-second step, 6 digits, SHA-1 — what authenticator apps use.
    static func totpCode(secret: String, at date: Date = .now) -> String {
        guard let key = base32Decode(secret) else { return "000000" }
        var counter = UInt64(date.timeIntervalSince1970 / 30).bigEndian
        let message = withUnsafeBytes(of: &counter) { Data($0) }
        let digest = Array(HMAC<Insecure.SHA1>.authenticationCode(
            for: message, using: SymmetricKey(data: key)
        ))
        let offset = Int(digest[digest.count - 1] & 0x0F)
        let truncated = (UInt32(digest[offset] & 0x7F) << 24)
            | (UInt32(digest[offset + 1]) << 16)
            | (UInt32(digest[offset + 2]) << 8)
            | UInt32(digest[offset + 3])
        return String(format: "%06u", truncated % 1_000_000)
    }

    private static func base32Decode(_ input: String) -> Data? {
        let alphabet = Array("ABCDEFGHIJKLMNOPQRSTUVWXYZ234567")
        var bits = 0
        var value = 0
        var output = Data()
        for character in input.uppercased() where character != "=" {
            guard let index = alphabet.firstIndex(of: character) else { return nil }
            value = (value << 5) | index
            bits += 5
            if bits >= 8 {
                output.append(UInt8((value >> (bits - 8)) & 0xFF))
                bits -= 8
            }
        }
        return output
    }

    private static func rfc822(_ date: Date) -> String {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.dateFormat = "EEE, dd MMM yyyy HH:mm:ss Z"
        return f.string(from: date)
    }
}

private final class ResponseBox: @unchecked Sendable {
    var data = Data()
    var response: HTTPURLResponse?
    var error: Error?
}
