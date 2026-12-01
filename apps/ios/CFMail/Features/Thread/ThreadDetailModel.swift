import Foundation
import OSLog

/// State for one open conversation: the messages, their lazily-fetched bodies,
/// and the best-effort AI extras the mailbox may have enabled.
@Observable
final class ThreadDetailModel {
    private static let log = Logger(subsystem: "dev.newspicel.cfmail", category: "thread")

    let threadId: String
    let mailboxId: String
    private let client: APIClient
    private unowned let app: AppModel
    private unowned let mail: MailStore

    private(set) var thread: MailThread?
    private(set) var messages: [Message] = []
    private(set) var bodies: [String: MessageBody] = [:]
    private(set) var loadingBodies: Set<String> = []
    private(set) var isLoading = true
    private(set) var error: String?

    var expanded: Set<String> = []

    // AI extras — only offered when the mailbox has `aiFeatures` on.
    private(set) var summaryBullets: [String]?
    private(set) var isSummarizing = false
    private(set) var smartReplies: [String] = []
    private(set) var isDrafting = false

    private(set) var unsubscribing = false

    @ObservationIgnored private var hubReload: Task<Void, Never>?

    init(threadId: String, mailboxId: String, client: APIClient, app: AppModel, mail: MailStore) {
        self.threadId = threadId
        self.mailboxId = mailboxId
        self.client = client
        self.app = app
        self.mail = mail
    }

    var mailbox: MailboxSummary? { mail.mailbox(id: mailboxId) }
    /// The shared `canChangeState`: without it nothing here marks, stars or
    /// trashes, and opening the conversation leaves it unread.
    var canChangeState: Bool { mailbox?.canChangeState ?? false }
    var hasAI: Bool { mailbox?.aiFeatures ?? false }
    var subject: String { thread?.subject ?? messages.last?.displaySubject ?? "Conversation" }

    var latestInbound: Message? {
        messages.filter(\.isInbound).max(by: { $0.date < $1.date })
    }

    var newest: Message? { messages.max(by: { $0.date < $1.date }) }

    // ─── Loading ────────────────────────────────────────────────────────────

    func load(markRead: Bool) async {
        do {
            let detail = try await client.thread(threadId)
            let known = Set(messages.map(\.id))
            thread = detail.thread
            messages = Self.shown(detail, inTrash: mail.view == .trash)
            error = nil
            isLoading = false

            // Open the newest message, including one that arrived while the
            // conversation was open; older ones stay collapsed.
            if let newest, expanded.isEmpty || !known.contains(newest.id) {
                expanded.insert(newest.id)
                await loadBody(for: newest)
            }
            if markRead, detail.thread.isUnread, await mail.knownMailbox(id: mailboxId)?.canChangeState == true {
                await setThreadRead()
            }
        } catch is CancellationError {
            return
        } catch {
            isLoading = false
            self.error = error.localizedDescription
            if let apiError = error as? APIError, apiError.isAuthFailure { app.handle(error) }
        }
    }

    func reload() async {
        await load(markRead: false)
    }

    /// As the web reader: a message trashed on its own leaves the conversation
    /// everywhere but Trash, which shows just those (or all of a trashed one).
    private static func shown(_ detail: ThreadDetailResponse, inTrash: Bool) -> [Message] {
        let all = detail.messages.sorted { $0.date < $1.date }
        guard !detail.thread.trashed else { return all }
        let shown = all.filter { $0.isTrashed == inTrash }
        return shown.isEmpty ? all : shown
    }

    /// The hub named this conversation (a reply landed, a peer moved or
    /// labelled it). Delivery fans out several events, so reload once the
    /// burst settles.
    func hubTouched() {
        hubReload?.cancel()
        hubReload = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(400))
            guard !Task.isCancelled, let self else { return }
            await self.reload()
        }
    }

    func loadBody(for message: Message) async {
        guard bodies[message.id] == nil, !loadingBodies.contains(message.id) else { return }
        loadingBodies.insert(message.id)
        defer { loadingBodies.remove(message.id) }
        do {
            bodies[message.id] = try await client.messageBody(message.id)
        } catch {
            Self.log.debug("body failed: \(error.localizedDescription, privacy: .public)")
            app.handle(error)
        }
    }

    func toggle(_ message: Message) async {
        if expanded.contains(message.id) {
            expanded.remove(message.id)
        } else {
            expanded.insert(message.id)
            await loadBody(for: message)
        }
    }

    // ─── Message actions ────────────────────────────────────────────────────

    private func setThreadRead() async {
        do {
            try await mail.writeRead(threadId: threadId, read: true)
            mail.noteThreadRead(threadId, mailboxId: mailboxId)
            applyLocally { $0.flags |= Flag.seen }
        } catch {
            app.handle(error)
        }
    }

    func markUnread() async {
        guard canChangeState else { return }
        do {
            try await mail.writeRead(threadId: threadId, read: false)
            applyLocally { $0.flags &= ~Flag.seen }
            await mail.loadList(reset: true)
            await mail.refreshCatalogue()
        } catch {
            app.handle(error)
        }
    }

    func toggleStar(_ message: Message) async {
        await setStarred(!message.isStarred, on: [message])
    }

    /// The conversation's star, as the list has it: starred while any message
    /// is; starring marks the newest, unstarring clears them all.
    var isStarred: Bool { messages.contains(where: \.isStarred) }

    func toggleThreadStar() async {
        let marked = messages.filter(\.isStarred)
        await setStarred(marked.isEmpty, on: marked.isEmpty ? [newest].compactMap(\.self) : marked)
    }

    private func setStarred(_ starred: Bool, on targets: [Message]) async {
        guard canChangeState, !targets.isEmpty else { return }
        for message in targets {
            update(message.id) { $0.flags = starred ? $0.flags | Flag.starred : $0.flags & ~Flag.starred }
        }
        do {
            for message in targets { _ = try await client.patchMessage(message.id, starred: starred) }
        } catch {
            for message in targets { update(message.id) { $0.flags = message.flags } }
            app.handle(error)
            return
        }
        await mail.loadCounts()
        if mail.view == .marked { await mail.loadList(reset: true) }
    }

    /// Both return true when that was the conversation's last message, so the
    /// reader has nothing left to show and should close.
    func trashMessage(_ message: Message) async -> Bool {
        do {
            _ = try await client.patchMessage(message.id, trash: true)
            messages.removeAll { $0.id == message.id }
            app.show("Message moved to Trash.", kind: .success) { [weak self] in
                guard let self else { return }
                _ = try? await self.client.patchMessage(message.id, trash: false)
                await self.reload()
                await self.mail.loadList(reset: true)
                await self.mail.loadCounts()
            }
            await mail.loadList(reset: true)
            await mail.loadCounts()
            return messages.isEmpty
        } catch {
            app.handle(error)
            return false
        }
    }

    func deleteMessage(_ message: Message) async -> Bool {
        do {
            try await client.deleteMessage(message.id)
            messages.removeAll { $0.id == message.id }
            await mail.loadList(reset: true)
            await mail.loadCounts()
            return messages.isEmpty
        } catch {
            app.handle(error)
            return false
        }
    }

    /// Returns an https target the caller must open, when the sender offers no
    /// server-side opt-out (`performUnsubscribe` in mail/unsubscribe.ts).
    func unsubscribe(from message: Message) async -> URL? {
        guard !unsubscribing else { return nil }
        unsubscribing = true
        defer { unsubscribing = false }
        do {
            let result = try await client.unsubscribe(messageId: message.id)
            if result.status == "unsubscribed" {
                app.show("Unsubscribe request sent.", kind: .success)
                return nil
            }
            return result.url.flatMap(URL.init(string:))
        } catch {
            app.handle(error)
            return nil
        }
    }

    func requestBlock(_ message: Message, note: String?) async {
        do {
            let status = try await client.requestBlock(messageId: message.id, note: note)
            switch status {
            case "already-blocked": app.show("That sender is already blocked.", kind: .info)
            case "pending": app.show("You've already asked to block this sender.", kind: .info)
            default: app.show("Sent to an admin for review.", kind: .success)
            }
        } catch {
            app.handle(error)
        }
    }

    func trustSender(of message: Message) async {
        do {
            let result = try await client.trustSender(messageId: message.id)
            update(message.id) {
                $0.pgpVerify = result.verify
                $0.pgpKey = MessagePgpKey(
                    fingerprint: result.fingerprint, source: result.source, verified: false
                )
                $0.pgpKeyEvent = nil
            }
            app.show("Key saved for \(message.fromAddr).", kind: .success)
        } catch {
            app.handle(error)
        }
    }

    // ─── Bytes ──────────────────────────────────────────────────────────────

    /// The instance origin, used as the web view's base so the server's
    /// same-origin image-proxy and `cid:` attachment URLs resolve.
    var baseURL: URL { client.baseURL }

    func download(_ attachment: Attachment, of message: Message) async throws -> URL {
        try await client.downloadAttachment(messageId: message.id, attachment: attachment)
    }

    func downloadRaw(_ message: Message) async throws -> URL {
        try await client.downloadRawMessage(message)
    }

    func report(_ error: any Error) { app.handle(error) }

    // ─── AI extras ──────────────────────────────────────────────────────────

    func summarize() async {
        guard hasAI, !isSummarizing else { return }
        isSummarizing = true
        defer { isSummarizing = false }
        do {
            let bullets = try await client.threadSummary(threadId)
            summaryBullets = bullets
            if bullets.isEmpty { app.show("The summary came back empty.", kind: .info) }
        } catch {
            app.handle(error)
        }
    }

    func draftReplies() async {
        guard hasAI, !isDrafting, let message = latestInbound else { return }
        isDrafting = true
        defer { isDrafting = false }
        do {
            smartReplies = try await client.smartReply(messageId: message.id)
            if smartReplies.isEmpty { app.show("No suggestions this time.", kind: .info) }
        } catch {
            app.handle(error)
        }
    }

    // ─── Local edits ────────────────────────────────────────────────────────

    private func update(_ id: String, _ mutate: (inout Message) -> Void) {
        guard let index = messages.firstIndex(where: { $0.id == id }) else { return }
        mutate(&messages[index])
    }

    private func applyLocally(_ mutate: (inout Message) -> Void) {
        for index in messages.indices where messages[index].isInbound {
            mutate(&messages[index])
        }
    }
}
