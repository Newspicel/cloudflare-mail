import XCTest
@testable import CFMail

/// Rules the app shares with the server and the web app, checked without a network.
final class RulesTests: XCTestCase {
    // ─── Preferences merge patch (PATCH /api/me/preferences) ────────────────

    func testAPatchCarriesOnlyWhatChanged() throws {
        let base = UserPrefs.parse(#"{"density":"compact","autoMarkRead":false,"webOnly":1}"#)
        var next = base
        next.density = "comfortable"
        let patch = next.mergePatch(from: base)
        XCTAssertEqual(Set(patch.keys), ["density"])
        XCTAssertEqual(patch["density"] as? String, "comfortable")
        XCTAssertTrue(base.mergePatch(from: base).isEmpty)
    }

    func testAClearedKeyIsSentAsNull() {
        let base = UserPrefs.parse(#"{"autoMarkRead":false}"#)
        var next = base
        next.autoMarkRead = nil
        XCTAssertTrue(next.mergePatch(from: base)["autoMarkRead"] is NSNull)
    }

    func testApplyingAPatchRoundTrips() {
        let base = UserPrefs.parse(#"{"density":"compact","timeFormat":"24h"}"#)
        var next = base
        next.timeFormat = nil
        next.defaultView = .sent
        XCTAssertEqual(base.applying(next.mergePatch(from: base)), next)
    }

    func testAnUnknownValueLeavesOnlyThatFieldUnset() {
        let prefs = UserPrefs.parse(#"{"defaultView":"someday","density":"compact"}"#)
        XCTAssertNil(prefs.defaultView)
        XCTAssertEqual(prefs.density, "compact")
        XCTAssertEqual(UserPrefs.parse("not json"), .empty)
    }

    // ─── Recipient addresses (shared `emailAddress`) ────────────────────────

    func testAddressesTheServerAccepts() {
        for address in ["a@example.com", " Ada.Lovelace+mail@sub.example.co.uk ", "o'brien@example.ie", "a@bücher.de"] {
            XCTAssertTrue(Fmt.isEmailAddress(address), address)
        }
    }

    func testAddressesTheServerRefuses() {
        for address in ["bad@@address", "a@b", "a@b.c", "no-at.example.com", "a@-example.com", ".a@example.com", "a b@example.com", ""] {
            XCTAssertFalse(Fmt.isEmailAddress(address), address)
        }
    }

    // ─── Shared state (shared `canChangeState`: READ and WRITE) ─────────────

    func testOnlyReadAndWriteTogetherChangeSharedState() throws {
        let data = try XCTUnwrap(#"{"id":"m","address":"team@example.com","displayName":null,"type":"group","expiresAt":null,"role":"member","perms":1,"unread":0,"pgpMode":"off","aiFeatures":false,"excludeFromAll":false}"#.data(using: .utf8))
        var mailbox = try APIClient.decoder.decode(MailboxSummary.self, from: data)
        XCTAssertFalse(mailbox.canChangeState, "read-only")
        mailbox.perms = Perm.read | Perm.manage
        XCTAssertFalse(mailbox.canChangeState, "read and manage")
        mailbox.perms = Perm.write
        XCTAssertTrue(mailbox.canWrite, "send-only can send")
        XCTAssertFalse(mailbox.canChangeState, "send-only")
        mailbox.perms = Perm.read | Perm.write
        XCTAssertTrue(mailbox.canChangeState)
        mailbox.perms = Perm.all
        XCTAssertTrue(mailbox.canChangeState)
    }

    // ─── Running a rule on existing mail (shared `runsOnExistingMail`) ──────

    func testOnlyWhatStillMakesSenseRunsOnExistingMail() {
        let all: [RuleAction] = [
            .applyLabel(labelId: "l"), .moveFolder(folderId: "f"), .markRead, .markSpam,
            .forward(to: "a@example.com"), .autoReply(subject: nil, body: "Away"), .hardBlock, .stopProcessing,
        ]
        XCTAssertEqual(all.filter(\.runsOnExistingMail).map(\.typeName), ["applyLabel", "moveFolder", "markRead", "markSpam"])
    }

    @MainActor
    func testARunFollowsTheCursorAndAddsUp() async throws {
        var batches = [
            RuleRunBatch(scanned: 200, matched: 3, cursor: "a"),
            RuleRunBatch(scanned: 40, matched: 2, cursor: nil),
        ]
        var asked: [String?] = []
        var seen: [Int] = []
        let total = try await RuleRunTotal.walk(
            step: { asked.append($0); return batches.removeFirst() },
            onProgress: { seen.append($0.scanned) }
        )
        XCTAssertEqual(asked, [nil, "a"])
        XCTAssertEqual(seen, [200, 240])
        XCTAssertEqual(total, RuleRunTotal(scanned: 240, matched: 5))
    }

    @MainActor
    func testACancelledRunAsksForNoFurtherBatch() async {
        var asked = 0
        let run = Task { @MainActor in
            try await RuleRunTotal.walk(
                step: { _ in
                    asked += 1
                    withUnsafeCurrentTask { $0?.cancel() }
                    return RuleRunBatch(scanned: 1, matched: 1, cursor: "more")
                },
                onProgress: { _ in }
            )
        }
        let result = await run.result
        XCTAssertThrowsError(try result.get())
        XCTAssertEqual(asked, 1)
    }

    // ─── Deadlines ──────────────────────────────────────────────────────────

    /// The credential identity store on the iOS 27 simulator never answers;
    /// sign-out and the codes screen must not wait on it.
    func testACallThatNeverAnswersIsLeftBehind() async {
        let start = ContinuousClock.now
        let answer = await withDeadline(.milliseconds(200), or: false) {
            await withCheckedContinuation { (_: CheckedContinuation<Bool, Never>) in }
        }
        XCTAssertFalse(answer)
        XCTAssertLessThan(ContinuousClock.now - start, .seconds(2))
        let quick = await withDeadline(.seconds(5), or: false) { true }
        XCTAssertTrue(quick)
    }

    // ─── Notification tiers ─────────────────────────────────────────────────

    /// The server's APNs fan-out falls back to `APNS_DEFAULT_TIERS`
    /// (packages/shared/src/push.ts) for a mailbox with no saved tiers; the
    /// app's local alerts must fall back to the same.
    func testUnsavedTiersMatchTheServersAPNsDefault() {
        XCTAssertEqual(NotifyConfig.unsaved.high, .important)
        XCTAssertEqual(NotifyConfig.unsaved.normal, .normal)
        XCTAssertEqual(NotifyConfig.unsaved.low, NotifyLevel.none)
        XCTAssertFalse(NotifyConfig.unsaved.isOff)
    }

    // ─── APNs environment ───────────────────────────────────────────────────

    private func profile(_ entitlements: String) -> Data {
        var data = Data([0x30, 0x82, 0x00, 0x3C, 0x8F])
        data += Data("""
        <?xml version="1.0" encoding="UTF-8"?>
        <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
        <plist version="1.0"><dict><key>Name</key><string>cfmail</string>
        <key>Entitlements</key><dict>\(entitlements)</dict></dict></plist>
        """.utf8)
        return data + Data([0x00, 0xA0, 0x82])
    }

    func testADevelopmentProfileMeansTheSandbox() {
        let env = PushRegistration.environment(profile: profile("<key>aps-environment</key><string>development</string>"))
        XCTAssertEqual(env, "development")
    }

    func testEverythingElseIsProduction() {
        XCTAssertEqual(PushRegistration.environment(profile: nil), "production")
        XCTAssertEqual(PushRegistration.environment(profile: Data("garbage".utf8)), "production")
        XCTAssertEqual(
            PushRegistration.environment(profile: profile("<key>aps-environment</key><string>production</string>")),
            "production"
        )
        XCTAssertEqual(PushRegistration.environment(profile: profile("<key>get-task-allow</key><true/>")), "production")
    }

    // ─── The session the notification extension borrows ─────────────────────

    func testTheExtensionSendsOnlyLiveCookiesForTheServer() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        func cookie(_ name: String, domain: String, expires: Date? = nil, secure: Bool = false) -> SharedSession.Cookie {
            .init(name: name, value: "v-\(name)", domain: domain, path: "/", expires: expires, isSecure: secure, isHTTPOnly: true)
        }
        let cookies = [
            cookie("session", domain: "mail.example.com", expires: now.addingTimeInterval(60), secure: true),
            cookie("parent", domain: ".example.com"),
            cookie("stale", domain: "mail.example.com", expires: now.addingTimeInterval(-1)),
            cookie("other", domain: "example.org"),
            cookie("lookalike", domain: "ail.example.com"),
        ]
        let https = URL(string: "https://mail.example.com/api/push/preview/m1")!
        XCTAssertEqual(SharedSession.cookieHeader(for: https, from: cookies, at: now), "session=v-session; parent=v-parent")
        let http = URL(string: "http://mail.example.com/api/push/preview/m1")!
        XCTAssertEqual(SharedSession.cookieHeader(for: http, from: cookies, at: now), "parent=v-parent")
        XCTAssertNil(SharedSession.cookieHeader(for: URL(string: "https://elsewhere.test/")!, from: cookies, at: now))
    }

    func testThePreviewRequestCarriesTheSessionAndOrigin() throws {
        let session = SharedSession.Cookie(
            name: "better-auth.session_token", value: "tok", domain: "127.0.0.1", path: "/",
            expires: nil, isSecure: false, isHTTPOnly: true
        )
        let base = URL(string: "http://127.0.0.1:8787")!
        let req = try XCTUnwrap(PushPreview.request(messageId: "m-1", baseURL: base, cookies: [session]))
        XCTAssertEqual(req.url?.absoluteString, "http://127.0.0.1:8787/api/push/preview/m-1")
        XCTAssertEqual(req.value(forHTTPHeaderField: "Cookie"), "better-auth.session_token=tok")
        XCTAssertEqual(req.value(forHTTPHeaderField: "Origin"), "http://127.0.0.1:8787")
        XCTAssertFalse(req.httpShouldHandleCookies)
        XCTAssertNil(PushPreview.request(messageId: "m-1", baseURL: URL(string: "https://other.test")!, cookies: [session]))
    }

    func testTheOriginIsSchemeHostAndPort() {
        XCTAssertEqual(SharedSession.origin(of: URL(string: "https://mail.example.com/")!), "https://mail.example.com")
        XCTAssertEqual(SharedSession.origin(of: URL(string: "http://127.0.0.1:8787")!), "http://127.0.0.1:8787")
    }
}
