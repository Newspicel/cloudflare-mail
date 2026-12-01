import Foundation
import OSLog
import UniformTypeIdentifiers

/// What the composer was opened for.
struct ComposeContext: Identifiable {
    enum Kind {
        case new
        case reply(message: Message, replyAll: Bool)
        case forward(message: Message)
        case draft(Draft)
    }

    let id = UUID()
    var kind: Kind
    /// Preferred sending mailbox; falls back to the first writable one.
    var mailboxId: String?
    var initialBody: String?
    var initialSubject: String?
    var initialTo: [AddressObject] = []
    var initialCc: [AddressObject] = []
    var initialBcc: [AddressObject] = []
}

@Observable
final class ComposeModel {
    private static let log = Logger(subsystem: "dev.newspicel.cfmail", category: "compose")

    private let client: APIClient
    private unowned let app: AppModel
    private unowned let mail: MailStore
    let context: ComposeContext

    // Fields
    var mailboxId: String = ""
    /// A plus-alias of the mailbox to send as (kept from a draft); nil sends as
    /// the mailbox's own address.
    var fromAddress: String?
    var to: [AddressObject] = []
    var cc: [AddressObject] = []
    var bcc: [AddressObject] = []
    /// Typed into a recipient field but not yet a chip.
    var pendingTo = ""
    var pendingCc = ""
    var pendingBcc = ""
    var subject = ""
    var body = ""
    var format: EditorFormat = .text
    var attachments: [DraftAttachment] = []
    var showsCcBcc = false

    /// Reply/forward context. The server re-quotes the original from its stored
    /// `.eml` at send time, so the app only carries the reference.
    private(set) var quote: MessageQuoteRef?
    /// A forward's own attachments, which go along unless taken off one by one.
    private(set) var forwardedAttachments: [Attachment] = []
    private(set) var omittedAttachmentIds: [String] = []
    private(set) var inReplyTo: String?
    private(set) var references: [String] = []

    // Options
    var followUpDays: Int?
    var scheduledDate: Date?

    // Status
    private(set) var draftId: String?
    private(set) var isSending = false
    private(set) var isUploading = false
    private(set) var isSavingDraft = false
    private(set) var blockedRecipients: [String] = []
    private(set) var signature: String?
    /// Set by the first edit. Until then an opened draft is never written
    /// back: its row may hold web formatting this editor has already dropped.
    private(set) var edited = false

    /// The debounce only: cancelling it never cancels a save on the wire.
    private var saveTask: Task<Void, Never>?
    /// The last queued save. Saves run one after another so a create that is
    /// still in flight can't be followed by a second create.
    private var lastSave: Task<Bool, Never>?
    private var loadedSignatureFor: String?
    /// Set once the message is sent or discarded: an autosave that was already
    /// in flight must not resurrect it as a fresh draft.
    private var isClosed = false

    init(context: ComposeContext, client: APIClient, app: AppModel, mail: MailStore) {
        self.context = context
        self.client = client
        self.app = app
        self.mail = mail
        configure()
    }

    // ─── Setup ──────────────────────────────────────────────────────────────

    /// A mailbox the user can send from: the preferred one when writable,
    /// otherwise the first writable one (a read-only share or a service mailbox
    /// can be the one on screen).
    private func sendable(_ preferred: String?) -> String {
        let writable = mail.writableMailboxes
        if let preferred, writable.contains(where: { $0.id == preferred }) { return preferred }
        return writable.first?.id ?? ""
    }

    private func configure() {
        mailboxId = sendable(context.mailboxId)
        to = context.initialTo
        cc = context.initialCc
        bcc = context.initialBcc
        showsCcBcc = !cc.isEmpty || !bcc.isEmpty
        if let initial = context.initialBody { body = initial }
        if let initial = context.initialSubject { subject = initial }

        switch context.kind {
        case .new:
            break

        case .reply(let message, let replyAll):
            mailboxId = sendable(context.mailboxId ?? message.mailboxId)
            subject = Self.prefixed(message.subject, with: "Re:")
            quote = MessageQuoteRef(messageId: message.id, kind: .reply)
            inReplyTo = message.messageIdHdr
            references = (message.references ?? []) + [message.messageIdHdr].compactMap(\.self)
            // Reply goes back to the sender — or, replying to something this
            // mailbox sent, back to whoever it was sent to. Reply-all adds the
            // other recipients minus the user's own addresses: the mailbox's,
            // the alias it was delivered to and the one this reply goes out from.
            let own = Set(
                [mail.mailbox(id: message.mailboxId)?.address, message.deliveredTo, fromMailbox?.address]
                    .compactMap { $0?.lowercased() }
            )
            if message.isInbound {
                to = [message.sender]
            } else {
                to = Self.deduplicated(message.toAddrs).filter { !own.contains($0.address.lowercased()) }
                if to.isEmpty { to = [message.sender] }
            }
            if replyAll {
                let chosen = Set(to.map { $0.address.lowercased() })
                let others = (message.toAddrs + (message.ccAddrs ?? []))
                    .filter {
                        let address = $0.address.lowercased()
                        return !own.contains(address) && address != message.fromAddr.lowercased() && !chosen.contains(address)
                    }
                cc = Self.deduplicated(others)
                showsCcBcc = !cc.isEmpty
            }

        case .forward(let message):
            mailboxId = sendable(context.mailboxId ?? message.mailboxId)
            subject = Self.prefixed(message.subject, with: "Fwd:")
            quote = MessageQuoteRef(messageId: message.id, kind: .forward)

        case .draft(let draft):
            draftId = draft.id
            mailboxId = draft.mailboxId
            if let alias = draft.fromAddress,
               alias.lowercased() != mail.mailbox(id: draft.mailboxId)?.address.lowercased() {
                fromAddress = alias
            }
            to = draft.toAddrs
            cc = draft.ccAddrs ?? []
            bcc = draft.bccAddrs ?? []
            subject = draft.subject
            body = draft.body
            format = draft.format == .html ? .text : draft.format
            attachments = draft.attachments
            // Older iOS builds also saved plain text as html: only real markup
            // is converted.
            if draft.format == .html, ComposeBody.isMarkup(draft.body) {
                // A rich-text draft from the web: its body is markup this
                // editor can't keep, so it carries on as plain text and its
                // inline images as ordinary attachments.
                body = ComposeBody.text(fromHTML: draft.body)
                attachments = attachments.map {
                    var attachment = $0
                    attachment.inline = nil
                    attachment.contentId = nil
                    return attachment
                }
                app.show("Formatting from the web editor isn't kept here; this draft continues as plain text.", kind: .info)
            }
            quote = draft.quote
            omittedAttachmentIds = draft.quote?.omitAttachmentIds ?? []
            inReplyTo = draft.inReplyTo
            references = draft.references ?? []
            showsCcBcc = !(draft.ccAddrs ?? []).isEmpty || !(draft.bccAddrs ?? []).isEmpty
            scheduledDate = draft.scheduledFor
        }

        if case .draft = context.kind {} else {
            format = app.prefs.composeDefaultMode == .markdown ? .markdown : .text
        }
    }

    private static func prefixed(_ subject: String, with prefix: String) -> String {
        let trimmed = subject.trimmingCharacters(in: .whitespaces)
        guard !trimmed.lowercased().hasPrefix(prefix.lowercased()) else { return trimmed }
        return trimmed.isEmpty ? prefix : "\(prefix) \(trimmed)"
    }

    private static func deduplicated(_ people: [AddressObject]) -> [AddressObject] {
        var seen = Set<String>()
        return people.filter { seen.insert($0.address.lowercased()).inserted }
    }

    /// The server appends the sending mailbox's signature to every message, so
    /// it is only shown here (below the body), never written into it.
    func loadSignature() async {
        guard !mailboxId.isEmpty, loadedSignatureFor != mailboxId else { return }
        loadedSignatureFor = mailboxId
        do {
            signature = try await client.mailboxSettings(mailboxId).signature?.nilIfBlank
        } catch {
            signature = nil
            Self.log.debug("signature lookup failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    /// The From picker moved the message to another mailbox: an alias of the
    /// old one would be refused there, and the draft row has to follow.
    func mailboxChanged() async {
        fromAddress = nil
        scheduleDraftSave()
        await loadSignature()
    }

    /// The cron replays the payload frozen at schedule time, so edits to a
    /// scheduled (or failed) draft would never be sent. Opening it for editing
    /// turns it back into an ordinary draft, as the web does.
    func unscheduleIfNeeded() async {
        guard case .draft(let draft) = context.kind,
              draft.scheduledFor != nil || draft.scheduledError != nil
        else { return }
        do {
            try await client.cancelScheduledDraft(draft.id)
            scheduledDate = nil
            app.show("Scheduled send cancelled — editing draft.", kind: .info)
            await mail.loadList(reset: true)
        } catch {
            app.handle(error)
        }
    }

    // ─── Validation ─────────────────────────────────────────────────────────

    var canSend: Bool {
        (!to.isEmpty || !pendingTo.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            && !hasInvalidRecipient && !mailboxId.isEmpty && !isSending && !isUploading
    }

    /// A recipient, chip or still typed, the server's `emailAddress` refuses.
    var hasInvalidRecipient: Bool {
        (to + cc + bcc).contains { !Fmt.isEmailAddress($0.address) }
            || [pendingTo, pendingCc, pendingBcc].contains { !RecipientField.parseList($0).rest.isEmpty }
    }

    var fromMailbox: MailboxSummary? { mail.mailbox(id: mailboxId) }
    var fromDisplay: String { fromAddress ?? fromMailbox?.address ?? "" }

    /// An opened draft nothing was done to: closing it leaves the row as it is.
    var isUntouchedDraft: Bool {
        guard case .draft = context.kind, !edited else { return false }
        return [pendingTo, pendingCc, pendingBcc].allSatisfy { $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    }

    var hasContent: Bool {
        !to.isEmpty || !subject.isEmpty || !body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || !attachments.isEmpty
            || [pendingTo, pendingCc, pendingBcc].contains { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    }

    /// Turns what's still typed in the recipient fields into recipients before
    /// a send or an explicit save. False, with the field named, while any of
    /// it isn't an address: dropping it would silently leave someone off.
    func commitPendingRecipients() -> Bool {
        var invalid: [String] = []
        func take(_ pending: inout String, into people: inout [AddressObject], _ field: String) {
            let (found, rest) = RecipientField.parseList(pending)
            if RecipientField.merge(found, into: &people) { edited = true }
            pending = rest
            if !rest.isEmpty { invalid.append("\(field): “\(rest)”") }
        }
        take(&pendingTo, into: &to, "To")
        take(&pendingCc, into: &cc, "Cc")
        take(&pendingBcc, into: &bcc, "Bcc")
        guard invalid.isEmpty else {
            app.show("Not an email address — \(invalid.joined(separator: ", ")).", kind: .failure)
            return false
        }
        return true
    }

    /// The deployment-wide blocklist rejects outbound to blocked addresses, so
    /// warn before the send round-trip rather than after it fails.
    func checkRecipients() async {
        let addresses = (to + cc + bcc).map(\.address)
        guard !addresses.isEmpty else {
            blockedRecipients = []
            return
        }
        do {
            blockedRecipients = try await client.blockedRecipients(addresses)
        } catch {
            blockedRecipients = []
        }
    }

    // ─── Attachments ────────────────────────────────────────────────────────

    var canAttachMore: Bool { attachments.count < AttachmentLimits.maxCount }

    /// Why a file of `size` bytes can't go along (shared `ATTACHMENT_LIMITS`).
    private func attachmentProblem(_ filename: String, size: Int) -> String? {
        let megabytes = { (bytes: Int) in "\(bytes / (1024 * 1024)) MB" }
        if !canAttachMore {
            return "A message can carry at most \(AttachmentLimits.maxCount) attachments."
        }
        if size > AttachmentLimits.maxFileBytes {
            return "“\(filename)” is too large: a file can be at most \(megabytes(AttachmentLimits.maxFileBytes))."
        }
        let left = AttachmentLimits.maxTotalBytes - attachmentsTotal
        if size > left {
            return "“\(filename)” doesn't fit: attachments can total at most \(megabytes(AttachmentLimits.maxTotalBytes)) per message (\(Fmt.bytes(max(0, left))) left)."
        }
        return nil
    }

    func attach(data: Data, filename: String, contentType: String) async {
        if let problem = attachmentProblem(filename, size: data.count) {
            app.show(problem, kind: .failure)
            return
        }
        isUploading = true
        defer { isUploading = false }
        do {
            let uploaded = try await client.uploadAttachment(
                data: data, filename: filename, contentType: contentType
            )
            attachments.append(
                DraftAttachment(
                    r2Key: uploaded.r2Key, filename: uploaded.filename,
                    contentType: uploaded.contentType, sizeBytes: uploaded.sizeBytes,
                    inline: false, contentId: nil
                )
            )
            scheduleDraftSave()
        } catch {
            app.handle(error)
        }
    }

    func attach(fileAt url: URL) async {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        do {
            if let size = try url.resourceValues(forKeys: [.fileSizeKey]).fileSize,
               let problem = attachmentProblem(url.lastPathComponent, size: size) {
                app.show(problem, kind: .failure)
                return
            }
            let data = try Data(contentsOf: url)
            let type = UTType(filenameExtension: url.pathExtension)?.preferredMIMEType
                ?? "application/octet-stream"
            await attach(data: data, filename: url.lastPathComponent, contentType: type)
        } catch {
            app.handle(error)
        }
    }

    func removeAttachment(_ attachment: DraftAttachment) {
        attachments.removeAll { $0.r2Key == attachment.r2Key }
        scheduleDraftSave()
    }

    var attachmentsTotal: Int { attachments.reduce(0) { $0 + $1.sizeBytes } }

    var carriedAttachments: [Attachment] {
        forwardedAttachments.filter { !omittedAttachmentIds.contains($0.id) }
    }

    func loadForwardedAttachments() async {
        guard let quote, quote.kind == .forward else { return }
        do {
            forwardedAttachments = try await client.messageBody(quote.messageId).visibleAttachments
        } catch {
            Self.log.debug("forwarded attachments failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    func removeForwarded(_ attachment: Attachment) {
        guard quote?.kind == .forward, !omittedAttachmentIds.contains(attachment.id) else { return }
        omittedAttachmentIds.append(attachment.id)
        quote?.omitAttachmentIds = omittedAttachmentIds
        scheduleDraftSave()
    }

    // ─── Drafts ─────────────────────────────────────────────────────────────

    /// Debounced autosave. The composer is a sheet the reader can swipe away,
    /// so anything typed should already be on the server by then.
    func scheduleDraftSave() {
        edited = true
        saveTask?.cancel()
        saveTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(2))
            guard !Task.isCancelled else { return }
            await self?.saveDraft(silent: true)
        }
    }

    /// Queues a save behind any still on the wire. The request runs in its own
    /// task, so a caller going away (or the debounce restarting) can't cancel
    /// a create the server may already have committed.
    @discardableResult
    func saveDraft(silent: Bool) async -> Bool {
        if !silent, !commitPendingRecipients() { return false }
        saveTask?.cancel()
        let previous = lastSave
        let save = Task { [weak self] () -> Bool in
            _ = await previous?.value
            return await self?.persistDraft(silent: silent) ?? false
        }
        lastSave = save
        return await save.value
    }

    /// Lets every queued save land, so `draftId` is final.
    private func settleSaves() async {
        saveTask?.cancel()
        _ = await lastSave?.value
    }

    private func persistDraft(silent: Bool) async -> Bool {
        guard !isClosed, hasContent, !mailboxId.isEmpty else { return false }
        isSavingDraft = true
        defer { isSavingDraft = false }
        let input = DraftInput(
            mailboxId: mailboxId,
            fromAddress: fromAddress ?? fromMailbox?.address,
            to: to,
            cc: cc,
            bcc: bcc,
            subject: subject,
            body: body,
            format: format,
            inReplyTo: inReplyTo,
            references: references.isEmpty ? nil : references,
            quote: quote,
            attachments: attachments
        )
        do {
            if let draftId {
                if edited { _ = try await client.updateDraft(draftId, input) }
            } else {
                let created = try await client.createDraft(input)
                if isClosed {
                    // Sent or discarded while this save was on the wire.
                    try? await client.deleteDraft(created.id)
                    return false
                }
                draftId = created.id
            }
            if !silent { app.show("Draft saved.", kind: .success) }
            return true
        } catch {
            if !silent { app.handle(error) }
            Self.log.debug("draft save failed: \(error.localizedDescription, privacy: .public)")
            return false
        }
    }

    func discardDraft() async {
        isClosed = true
        await settleSaves()
        guard let draftId else { return }
        do {
            try await client.deleteDraft(draftId)
            self.draftId = nil
        } catch {
            app.handle(error)
        }
    }

    /// Whether closing without a prompt would still leave a draft behind —
    /// everything typed was deleted again, but an autosave already ran.
    var hasStaleDraft: Bool { draftId != nil && !hasContent }

    // ─── Sending ────────────────────────────────────────────────────────────

    private func payload() -> SendMessageInput {
        SendMessageInput(
            mailboxId: mailboxId,
            fromAddress: fromAddress,
            to: to,
            cc: cc.isEmpty ? nil : cc,
            bcc: bcc.isEmpty ? nil : bcc,
            subject: subject,
            text: body,
            html: format == .markdown ? ComposeBody.html(fromMarkdown: body) : nil,
            inReplyTo: inReplyTo,
            references: references.isEmpty ? nil : references,
            quote: quote,
            attachments: attachments.isEmpty ? nil : attachments,
            followUpDays: followUpDays
        )
    }

    /// Returns true when the composer should close.
    func send() async -> Bool {
        guard canSend, commitPendingRecipients(), !to.isEmpty else { return false }
        isSending = true
        defer { isSending = false }
        await settleSaves()
        do {
            let result = try await client.sendMessage(payload())
            isClosed = true
            if let draftId { try? await client.deleteDraft(draftId) }
            if let warning = result.pgpWarning {
                app.show(warning, kind: .info)
            } else {
                app.show("Sent.", kind: .success)
            }
            await mail.refreshEverything()
            return true
        } catch {
            app.handle(error)
            return false
        }
    }

    /// Deferred send. The server replays the resolved payload at the chosen
    /// time, so a draft has to exist first for it to hang off.
    func schedule(at date: Date) async -> Bool {
        guard canSend, commitPendingRecipients(), !to.isEmpty else { return false }
        isSending = true
        defer { isSending = false }
        guard await saveDraft(silent: true), let draftId else {
            app.show("Couldn't save the draft to schedule it.", kind: .failure)
            return false
        }
        do {
            try await client.scheduleDraft(draftId, sendAt: date, payload: payload())
            isClosed = true
            app.show("Scheduled for \(date.formatted(date: .abbreviated, time: .shortened)).", kind: .success)
            await mail.refreshEverything()
            return true
        } catch {
            app.handle(error)
            return false
        }
    }
}
