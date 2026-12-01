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
        launchSettled()
        signIn(server: api.server)
    }

    /// Launches signed in as `account`, signing whoever is in out first.
    func launch(as account: TestAPI) {
        launchSettled()
        if app.descendants(matching: .any)["mail.list"].exists { signOutInApp() }
        signIn(server: account.server, as: account)
    }

    /// Launches and waits for the list or a form; a server a previous test
    /// pointed the app at that is gone now is forgotten.
    private func launchSettled() {
        app.launch()
        let list = app.descendants(matching: .any)["mail.list"]
        let server = app.textFields["server.address"]
        let email = app.textFields["signin.email"]
        let unreachable = app.buttons["unreachable.retry"]
        _ = waitFor(30) { list.exists || server.exists || email.exists || unreachable.exists }
        if unreachable.exists { tap(app.buttons["Change server"]) }
    }

    /// Whatever of the server and sign-in screens is showing, through to the list.
    func signIn(server address: String, as account: TestAPI? = nil) {
        let account = account ?? api!
        let list = app.descendants(matching: .any)["mail.list"]
        let server = app.textFields["server.address"]
        if server.waitForExistence(timeout: 2) {
            server.tap()
            server.typeText(address)
            app.buttons["server.continue"].tap()
        }
        let email = app.textFields["signin.email"]
        if email.waitForExistence(timeout: 8) {
            email.tap()
            email.typeText(account.email)
            let pw = app.secureTextFields["signin.password"]
            pw.tap()
            pw.typeText(account.password)
            app.buttons["signin.submit"].tap()
            // Sign-in is rate limited per address, which the test's own API
            // client counts against too: wait out the window.
            let limited = app.staticTexts.matching(NSPredicate(format: "label CONTAINS[c] 'too many requests'")).firstMatch
            for _ in 0..<4 where !list.waitForExistence(timeout: 10) && limited.exists {
                sleep(20)
                app.buttons["signin.submit"].tap()
            }
            dismissSavePassword()
        }
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        for label in ["Allow", "Don't Allow"] where springboard.buttons[label].waitForExistence(timeout: 2) {
            springboard.buttons[label].tap()
            break
        }
        XCTAssertTrue(list.waitForExistence(timeout: 30), "never reached the list")
    }

    func signOutInApp(within timeout: TimeInterval = 10) {
        openSidebar()
        tap(app.buttons["Settings"].firstMatch)
        let signOut = app.buttons["Sign out"].firstMatch
        _ = signOut.waitForExistence(timeout: 10)
        scrollTo(signOut)
        let row = signOut.frame
        tap(signOut)
        let confirm = app.buttons.matching(identifier: "Sign out")
        var dialog: XCUIElement?
        _ = waitFor(5) {
            dialog = confirm.allElementsBoundByIndex.first { $0.exists && $0.frame != row }
            return dialog != nil
        }
        XCTAssertNotNil(dialog, "no sign-out confirmation")
        dialog?.tap()
        XCTAssertTrue(app.textFields["signin.email"].waitForExistence(timeout: timeout), "sign-out didn't reach the sign-in form")
    }

    /// Whatever state a test left the app in, the next one starts signed out,
    /// so it signs in as its own account.
    func leaveSignedOut() {
        app.terminate()
        app.launch()
        let list = app.descendants(matching: .any)["mail.list"]
        _ = waitFor(30) { list.exists || self.app.textFields["signin.email"].exists || self.app.textFields["server.address"].exists }
        if list.exists { signOutInApp() }
    }

    /// A simulator without the password saved offers to save it after a sign-in.
    /// It comes up a moment after the list does.
    func dismissSavePassword() {
        _ = app.descendants(matching: .any)["mail.list"].waitForExistence(timeout: 30)
        let sheet = app.sheets["Save Password?"]
        guard sheet.waitForExistence(timeout: 5) else { return }
        for _ in 0..<3 where sheet.exists {
            sheet.buttons["Not Now"].tap()
            _ = waitGone(sheet, 3)
        }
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
