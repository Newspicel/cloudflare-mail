import XCTest

/// What the tests that drive the app against a running instance share: the
/// gate on TEST_RUNNER_CFMAIL_TEST_SERVER / _EMAIL / _PASSWORD (without them
/// every test skips), a `TestAPI` for the same account, and the UI helpers.
@MainActor
class LiveServerUITestCase: XCTestCase {
    lazy var app = XCUIApplication()
    nonisolated(unsafe) var api: TestAPI!
    let token = String(UUID().uuidString.prefix(8))

    override func setUpWithError() throws {
        let env = ProcessInfo.processInfo.environment
        guard let server = env["CFMAIL_TEST_SERVER"], let email = env["CFMAIL_TEST_EMAIL"],
              let password = env["CFMAIL_TEST_PASSWORD"], env["CFMAIL_TEST_TOTP_SECRET"] == nil
        else { throw XCTSkip("set CFMAIL_TEST_SERVER, _EMAIL and _PASSWORD for an account without 2FA") }
        continueAfterFailure = false
        api = try TestAPI(server: server, email: email, password: password)
    }

    // ─── Helpers ────────────────────────────────────────────────────────────

    func launchSignedIn() {
        app.launch()
        let list = app.descendants(matching: .any)["mail.list"]
        let server = app.textFields["server.address"]
        let email = app.textFields["signin.email"]
        let unreachable = app.buttons["unreachable.retry"]
        _ = waitFor(30) { list.exists || server.exists || email.exists || unreachable.exists }
        // A server a previous test pointed the app at that is gone now.
        if unreachable.exists { tap(app.buttons["Change server"]) }
        signIn(server: api.server)
    }

    /// Whatever of the server and sign-in screens is showing, through to the list.
    func signIn(server address: String) {
        let server = app.textFields["server.address"]
        if server.waitForExistence(timeout: 2) {
            server.tap()
            server.typeText(address)
            app.buttons["server.continue"].tap()
        }
        let email = app.textFields["signin.email"]
        if email.waitForExistence(timeout: 8) {
            email.tap()
            email.typeText(api.email)
            let pw = app.secureTextFields["signin.password"]
            pw.tap()
            pw.typeText(api.password)
            app.buttons["signin.submit"].tap()
        }
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        for label in ["Allow", "Don't Allow"] where springboard.buttons[label].waitForExistence(timeout: 2) {
            springboard.buttons[label].tap()
            break
        }
        XCTAssertTrue(app.descendants(matching: .any)["mail.list"].waitForExistence(timeout: 30), "never reached the list")
    }

    func threadRow(_ subject: String) -> XCUIElement {
        app.descendants(matching: .any).matching(identifier: subject).firstMatch
    }

    func open(_ subject: String) {
        let row = threadRow(subject)
        XCTAssertTrue(row.waitForExistence(timeout: 30), "\(subject) not in the list")
        row.tap()
    }

    func unreadSubtitle() -> String {
        let text = app.navigationBars.staticTexts.matching(NSPredicate(format: "label CONTAINS 'unread' OR label CONTAINS 'Every mailbox'")).firstMatch
        return text.exists ? text.label : ""
    }

    func openSidebar() {
        let back = app.navigationBars.buttons["Mailboxes"].firstMatch
        if back.waitForExistence(timeout: 5) { back.tap() }
        XCTAssertTrue(app.navigationBars["Mailboxes"].waitForExistence(timeout: 10), "sidebar didn't open")
    }

    func openMailboxSettings() {
        tap(app.buttons["Settings"].firstMatch)
        let row = app.buttons.matching(NSPredicate(format: "label ENDSWITH 'Personal · owner'")).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 10), "mailbox row missing in Settings")
        row.tap()
    }

    func goBack() {
        let bars = app.navigationBars
        guard bars.count > 0 else { return }
        let back = bars.buttons["BackButton"].firstMatch
        if back.exists { back.tap(); return }
        bars.element(boundBy: bars.count - 1).buttons.element(boundBy: 0).tap()
    }

    func typeRecipient(_ address: String) {
        let to = app.textFields.firstMatch
        tap(to)
        to.typeText(address + "\n")
    }

    func clear(_ element: XCUIElement) {
        tap(element)
        let current = (element.value as? String) ?? ""
        if !current.isEmpty {
            element.press(forDuration: 1.0)
            let selectAll = app.menuItems["Select All"]
            if selectAll.waitForExistence(timeout: 2) {
                selectAll.tap()
                element.typeText(XCUIKeyboardKey.delete.rawValue)
            } else {
                element.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: current.count + 2))
            }
        }
    }

    func tap(_ element: XCUIElement, file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertTrue(element.waitForExistence(timeout: 10), "missing: \(element)", file: file, line: line)
        element.tap()
    }

    func scrollTo(_ element: XCUIElement) {
        var tries = 0
        while !(element.exists && element.isHittable) && tries < 8 {
            app.collectionViews.firstMatch.swipeUp()
            tries += 1
        }
    }

    func waitGone(_ element: XCUIElement, _ timeout: TimeInterval) -> Bool {
        let gone = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: element)
        return XCTWaiter().wait(for: [gone], timeout: timeout) == .completed
    }

    func waitFor(_ timeout: TimeInterval = 15, _ condition: @escaping () -> Bool) -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if condition() { return true }
            Thread.sleep(forTimeInterval: 1)
        }
        return false
    }

    func assertNoErrorBanner(_ what: String, file: StaticString = #filePath, line: UInt = #line) {
        let error = app.staticTexts.matching(NSPredicate(
            format: "label CONTAINS[c] 'couldn' OR label CONTAINS[c] 'failed' OR label CONTAINS[c] 'error' OR label CONTAINS[c] 'not be read' OR label CONTAINS[c] 'missing'"
        )).firstMatch
        if error.exists {
            attach("error-\(what)")
            XCTFail("error shown while \(what): \(error.label)", file: file, line: line)
        }
    }

    func attach(_ name: String) {
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }
}
