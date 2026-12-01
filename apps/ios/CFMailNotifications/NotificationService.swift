import Foundation
import OSLog
import Synchronization
import UserNotifications

/// Turns a new-mail push into the alert the reader would have got locally.
///
/// What Apple carries is generic on purpose ("New mail" and the mailbox
/// address, plus ids): no mail content goes through APNs. This asks the
/// reader's own server for the sender, subject and preview line, with the
/// session the app leaves in the shared Keychain group, and rewrites the
/// alert. Anything short of a clean answer delivers the generic alert as it
/// came. Nothing it fetches is cached, stored or logged.
nonisolated final class NotificationService: UNNotificationServiceExtension {
    private let current = Mutex<(delivery: Delivery, work: Task<Void, Never>)?>(nil)

    /// `sending`: the system hands both over and only waits for the handler,
    /// so they can move to the task that finishes the job.
    override func didReceive(
        _ request: sending UNNotificationRequest,
        withContentHandler contentHandler: sending @escaping (UNNotificationContent) -> Void
    ) {
        let info = request.content.userInfo
        let messageId = info["kind"] as? String == "mail" ? info["messageId"] as? String : nil
        let mailboxId = info["mailboxId"] as? String
        let delivery = Delivery(handler: contentHandler, content: request.content, mailboxId: mailboxId)
        let work = Task {
            delivery.deliver(await Preview.fetch(messageId: messageId))
        }
        current.withLock { $0 = (delivery, work) }
    }

    override func serviceExtensionTimeWillExpire() {
        current.withLock {
            $0?.work.cancel()
            $0?.delivery.deliver(nil)
        }
    }
}

/// The content handler, called exactly once: by the fetch or by the clock,
/// whichever comes first. Either way the alert names its mailbox for a Focus
/// filter (`MailboxFocusFilter`) to hold back.
nonisolated private final class Delivery: Sendable {
    private struct State: ~Copyable {
        var handler: ((UNNotificationContent) -> Void)?
        var content: UNNotificationContent
    }

    private let state: Mutex<State>
    private let mailboxId: String?

    init(handler: sending @escaping (UNNotificationContent) -> Void, content: sending UNNotificationContent, mailboxId: String?) {
        state = Mutex(State(handler: handler, content: content))
        self.mailboxId = mailboxId
    }

    func deliver(_ preview: PushPreview?) {
        state.withLock { s in
            guard let handler = s.handler else { return }
            s.handler = nil
            guard let content = s.content.mutableCopy() as? UNMutableNotificationContent else {
                handler(s.content)
                return
            }
            if let mailboxId {
                content.threadIdentifier = mailboxId
                content.filterCriteria = mailboxId
            }
            if let preview {
                content.title = preview.title
                content.subtitle = preview.subtitle
                content.body = preview.body
                content.badge = NSNumber(value: preview.unreadTotal)
            }
            handler(content)
        }
    }
}

nonisolated private enum Preview {
    private static let log = Logger(subsystem: "dev.newspicel.cfmail", category: "notification-service")

    /// `GET /api/push/preview/:messageId` with the app's session; nil on any failure.
    static func fetch(messageId: String?) async -> PushPreview? {
        guard let messageId, let base = SharedSession.server() else { return nil }
        guard let req = PushPreview.request(messageId: messageId, baseURL: base, cookies: SharedSession.cookies()) else {
            log.info("no session to fetch a preview with")
            return nil
        }

        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.httpCookieStorage = nil
        config.httpShouldSetCookies = false
        config.timeoutIntervalForResource = 20
        let session = URLSession(configuration: config)
        defer { session.finishTasksAndInvalidate() }
        do {
            let (data, response) = try await session.data(for: req)
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            guard status == 200 else {
                log.error("preview answered \(status, privacy: .public)")
                return nil
            }
            return try JSONDecoder().decode(PushPreview.self, from: data)
        } catch {
            log.error("preview failed: \((error as NSError).domain, privacy: .public) \((error as NSError).code, privacy: .public)")
            return nil
        }
    }
}
