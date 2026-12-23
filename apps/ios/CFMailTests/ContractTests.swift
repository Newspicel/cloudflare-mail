import XCTest
@testable import CFMail

/// The client contract. `Fixtures/*.json` are real responses, captured from
/// the composed Worker by apps/worker/test/contract.test.ts (`pnpm fixtures`
/// rewrites them). Each is served to the app's own endpoint call, so it goes
/// through the real decoder into the real model, and the route the app asks
/// for is checked too. A fixture nothing here reads fails the suite: a new
/// endpoint can't be forgotten.
final class ContractTests: XCTestCase {
    private struct Reader: Sendable {
        /// "METHOD /path" the app requests; nil for what isn't a request.
        var route: String?
        var status = 200
        var read: @Sendable (APIClient, Data) async throws -> Void
    }

    private static let readers: [String: Reader] = [
        "app-password-created": Reader(route: "POST /api/app-passwords") { c, _ in
            let created = try await c.createAppPassword(mailboxId: "mailbox-team", name: "iPhone")
            XCTAssertEqual(created.username, "team@example.com")
        },
        "app-passwords": Reader(route: "GET /api/app-passwords") { c, _ in
            let list = try await c.appPasswords()
            XCTAssertFalse(list.passwords.isEmpty)
            XCTAssertNotNil(list.imap)
        },
        "attachment-upload": Reader(route: "POST /api/attachments/upload") { c, _ in
            _ = try await c.uploadAttachment(data: Data("hello bytes".utf8), filename: "note.txt", contentType: "text/plain")
        },
        "blocklist-check": Reader(route: "POST /api/blocklist/check") { c, _ in
            _ = try await c.blockedRecipients(["alice@elsewhere.test"])
        },
        "contacts": Reader(route: "GET /api/contacts") { c, _ in _ = try await c.contacts() },
        "draft": Reader(route: "GET /api/drafts/draft-1") { c, _ in _ = try await c.draft("draft-1") },
        "draft-created": Reader(route: "POST /api/drafts") { c, _ in
            _ = try await c.createDraft(DraftInput(mailboxId: "mailbox-team", subject: "Re: Quarterly planning"))
        },
        "drafts": Reader(route: "GET /api/drafts") { c, _ in
            let list = try await c.drafts(mailboxId: "mailbox-team")
            XCTAssertFalse(list.drafts.isEmpty)
        },
        "error-forbidden": Reader(route: "PATCH /api/threads/thread-invite", status: 403) { c, _ in
            do {
                _ = try await c.patchThread("thread-invite", trashed: true)
                XCTFail("a 403 decoded as success")
            } catch APIError.forbidden(let message) {
                XCTAssertEqual(message, "You don't have permission to do that.")
            }
        },
        "error-validation": Reader(route: "POST /api/labels", status: 400) { c, _ in
            do {
                _ = try await c.createLabel(mailboxId: "mailbox-team", name: "", color: nil)
                XCTFail("a 400 decoded as success")
            } catch APIError.http(let status, let message) {
                XCTAssertEqual(status, 400)
                XCTAssertEqual(message, "Name is required.")
            }
        },
        "folder-created": Reader(route: "POST /api/folders") { c, _ in
            _ = try await c.createFolder(name: "Receipts", color: "#22aa55")
        },
        "folder-threads": Reader(route: "GET /api/folders/folder-1/threads") { c, _ in
            let list = try await c.folderThreads("folder-1")
            XCTAssertNotNil(list.threads.first?.bimiSenders)
        },
        "folders": Reader(route: "GET /api/folders") { c, _ in _ = try await c.folders() },
        "hub-events": Reader(route: nil) { _, data in
            let samples = try XCTUnwrap(try JSONSerialization.jsonObject(with: data) as? [[String: Any]])
            var stream = ""
            for sample in samples {
                let json = try JSONSerialization.data(withJSONObject: sample)
                stream += "event: \(sample["type"] ?? "")\ndata: \(String(decoding: json, as: UTF8.self))\n\n"
            }
            var parser = SSEParser()
            let events = Data(stream.utf8).compactMap { parser.push($0) }.compactMap { HubEvent.parse(Data($0.data.utf8)) }
            XCTAssertEqual(events.count, samples.count)
            for event in events {
                if case .unknown(let type) = event { XCTFail("no HubEvent case for \(type)") }
            }
        },
        "label-created": Reader(route: "POST /api/labels") { c, _ in
            _ = try await c.createLabel(mailboxId: "mailbox-team", name: "Work", color: "#3366ff")
        },
        "labels": Reader(route: "GET /api/labels") { c, _ in _ = try await c.labels(mailboxId: "mailbox-team") },
        "labels-by-threads": Reader(route: "GET /api/labels/by-threads") { c, _ in
            _ = try await c.labels(forThreads: ["thread-invite", "thread-plain"])
        },
        "mailbox-contact-keys": Reader(route: "GET /api/mailboxes/mailbox-team/contacts") { c, _ in
            _ = try await c.contactKeys(mailboxId: "mailbox-team")
        },
        "mailbox-invite-created-invited": Reader(route: "POST /api/mailboxes/mailbox-team/invites") { c, _ in
            let created = try await c.inviteMember(
                mailboxId: "mailbox-team", email: "newcomer@example.com", read: true, write: true, manage: false
            )
            XCTAssertEqual(created.status, "invited")
            XCTAssertNotNil(created.invite)
        },
        "mailbox-invite-created-member": Reader(route: "POST /api/mailboxes/mailbox-team/invites") { c, _ in
            let created = try await c.inviteMember(
                mailboxId: "mailbox-team", email: "reader@example.com", read: true, write: true, manage: false
            )
            XCTAssertEqual(created.status, "member")
            XCTAssertNotNil(created.member)
        },
        "mailbox-invites": Reader(route: "GET /api/mailboxes/mailbox-team/invites") { c, _ in
            _ = try await c.mailboxInvites("mailbox-team")
        },
        "mailbox-members": Reader(route: "GET /api/mailboxes/mailbox-team/members") { c, _ in
            let res = try await c.mailboxMembers("mailbox-team")
            XCTAssertFalse(res.ownerUserId.isEmpty)
            XCTAssertFalse(res.members.contains { $0.userId == res.ownerUserId })
        },
        "mailbox-settings": Reader(route: "GET /api/mailboxes/mailbox-team/settings") { c, _ in
            _ = try await c.mailboxSettings("mailbox-team")
        },
        "mailboxes": Reader(route: "GET /api/mailboxes") { c, _ in
            let mailboxes = try await c.mailboxes()
            XCTAssertFalse(mailboxes.isEmpty)
        },
        "me": Reader(route: "GET /api/me") { c, _ in
            let me = try await c.me()
            XCTAssertNotNil(me)
        },
        "message-body": Reader(route: "GET /api/messages/msg-invite/body") { c, _ in
            let body = try await c.messageBody("msg-invite")
            XCTAssertNotNil(body.calendar)
            XCTAssertFalse(body.attachments.isEmpty)
        },
        "message-patch": Reader(route: "PATCH /api/messages/msg-plain") { c, _ in
            _ = try await c.patchMessage("msg-plain", starred: true)
        },
        "message-send": Reader(route: "POST /api/messages/send") { c, _ in
            _ = try await c.sendMessage(SendMessageInput(
                mailboxId: "mailbox-team", to: [AddressObject(address: "alice@elsewhere.test")],
                subject: "Re: Quarterly planning", text: "Count me in."
            ))
        },
        "push-config": Reader(route: "GET /api/push/config") { c, _ in
            let config = try await c.pushConfig()
            XCTAssertEqual(config.apnsTopic, "dev.example.cfmail")
        },
        "push-device": Reader(route: "PUT /api/push/devices") { c, _ in
            let device = try await c.registerPushDevice(
                token: String(repeating: "ab", count: 32), environment: "production", bundleId: "dev.example.cfmail"
            )
            XCTAssertTrue(device.active)
        },
        "push-mailboxes": Reader(route: "GET /api/push/mailboxes") { c, _ in
            let configs = try await c.notifyConfigs()
            XCTAssertFalse(configs.isEmpty)
        },
        // The notification extension reads this one, with a plain decoder.
        "push-preview": Reader(route: nil) { _, data in
            let preview = try JSONDecoder().decode(PushPreview.self, from: data)
            XCTAssertEqual(preview.subtitle, "Quarterly planning")
        },
        "reminder-created": Reader(route: "POST /api/reminders") { c, _ in
            _ = try await c.createReminder(
                mailboxId: "mailbox-team", threadId: "thread-invite", messageId: nil,
                at: .now.addingTimeInterval(86_400), note: "Book the room"
            )
        },
        "reminders": Reader(route: "GET /api/reminders") { c, _ in _ = try await c.reminders() },
        "rule-created": Reader(route: "POST /api/rules") { c, _ in
            _ = try await c.createRule(RuleInput(mailboxId: "mailbox-team", name: "Newsletters"))
        },
        "rule-run": Reader(route: "POST /api/rules/rule-1/run") { c, _ in
            let batch = try await c.runRule("rule-1", dryRun: true)
            XCTAssertGreaterThan(batch.scanned, 0)
            XCTAssertNil(batch.cursor)
        },
        "rules": Reader(route: "GET /api/rules") { c, _ in
            let rules = try await c.rules(mailboxId: "mailbox-team")
            XCTAssertFalse(rules.isEmpty)
        },
        "search": Reader(route: "GET /api/search") { c, _ in
            let results = try await c.search(SearchQuery(q: "planning", mailboxId: "mailbox-team")).results
            XCTAssertNotNil(results.first?.dmarcPass)
            XCTAssertNotNil(results.first?.toAddrs)
        },
        "temp-domains": Reader(route: "GET /api/temp/domains") { c, _ in _ = try await c.tempDomains() },
        "thread": Reader(route: "GET /api/threads/thread-invite") { c, _ in
            let detail = try await c.thread("thread-invite")
            XCTAssertNotNil(detail.thread.bimiSenders)
            XCTAssertNotNil(detail.messages.first?.dmarcPass)
        },
        "thread-counts": Reader(route: "GET /api/threads/counts") { c, _ in
            _ = try await c.folderCounts(mailboxId: "mailbox-team")
        },
        "thread-patch": Reader(route: "PATCH /api/threads/thread-plain") { c, _ in
            _ = try await c.patchThread("thread-plain", trashed: true)
        },
        "threads": Reader(route: "GET /api/threads") { c, _ in
            let list = try await c.threads(mailboxId: "mailbox-team", view: .inbox)
            XCTAssertNotNil(list.threads.first?.bimiSenders)
        },
        "users-directory": Reader(route: "GET /api/users/directory") { c, _ in _ = try await c.userDirectory() },
    ]

    private static var fixtures: [String: URL] {
        let bundle = Bundle(for: ContractTests.self)
        let urls = (bundle.urls(forResourcesWithExtension: "json", subdirectory: nil) ?? [])
            + (bundle.urls(forResourcesWithExtension: "json", subdirectory: "Fixtures") ?? [])
        return Dictionary(urls.map { ($0.deletingPathExtension().lastPathComponent, $0) }) { a, _ in a }
    }

    func testEveryFixtureDecodesTheWayTheAppReadsIt() async throws {
        let fixtures = Self.fixtures
        XCTAssertGreaterThanOrEqual(fixtures.count, 42, "the fixtures aren't in the test bundle")
        let client = StubURLProtocol.client()
        for (name, url) in fixtures.sorted(by: { $0.key < $1.key }) {
            guard let reader = Self.readers[name] else {
                XCTFail("\(name).json: nothing reads it. Add the app's call for that endpoint here.")
                continue
            }
            let data = try Data(contentsOf: url)
            StubURLProtocol.answer { _ in .init(status: reader.status, body: data) }
            do {
                try await reader.read(client, data)
            } catch {
                XCTFail("\(name).json: \(error)")
            }
            if let route = reader.route {
                XCTAssertEqual(StubURLProtocol.requests, [route], "\(name).json")
            }
        }
    }

    func testEveryReaderHasItsFixture() {
        let missing = Set(Self.readers.keys).subtracting(Self.fixtures.keys)
        XCTAssertEqual(missing, [], "readers for fixtures that no longer exist")
    }
}
