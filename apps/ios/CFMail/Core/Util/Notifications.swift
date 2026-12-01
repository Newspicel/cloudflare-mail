import Foundation
import OSLog
import UserNotifications

/// A tap on a notification, handed to the UI so it can open the thread.
nonisolated struct NotificationTap: Sendable, Hashable {
    var mailboxId: String
    var threadId: String
}

/// Alerts for new mail and fired reminders, and the delegate every alert's
/// tap and presentation go through, local or pushed.
///
/// New mail arrives by APNs when the server has a key (`PushRegistration`);
/// then `newMail` raises nothing, so each message alerts once. Without one,
/// it is raised here: from the SSE stream while the app is running and from an
/// opportunistic background refresh otherwise. Reminders and failed scheduled
/// sends are always local.
@MainActor
final class Notifications {
    static let shared = Notifications()
    nonisolated private static let log = Logger(subsystem: "dev.newspicel.cfmail", category: "notifications")

    private let delegate = Delegate()
    /// Set by the app so a tap can route into the thread.
    var onTap: ((NotificationTap) -> Void)?
    /// The conversation on screen, whose alerts would only interrupt it.
    var visibleThreadId: (() -> String?)?

    private init() {
        delegate.owner = self
        UNUserNotificationCenter.current().delegate = delegate
    }

    @discardableResult
    func requestAuthorization() async -> Bool {
        do {
            let granted = try await UNUserNotificationCenter.current()
                .requestAuthorization(options: [.alert, .sound, .badge])
            if granted { PushRegistration.shared.authorizationGranted() }
            return granted
        } catch {
            Self.log.error("authorization failed: \(error.localizedDescription, privacy: .public)")
            return false
        }
    }

    var authorizationStatus: UNAuthorizationStatus {
        get async { await UNUserNotificationCenter.current().notificationSettings().authorizationStatus }
    }

    func newMail(
        threadId: String, mailboxId: String,
        sender: String, subject: String, preview: String, level: NotifyLevel
    ) {
        guard level != .none, !PushRegistration.shared.suppressesLocalMailAlerts else { return }
        let content = UNMutableNotificationContent()
        content.title = sender
        content.subtitle = subject.nilIfBlank ?? "(no subject)"
        content.body = preview
        content.sound = .default
        content.threadIdentifier = mailboxId
        content.filterCriteria = mailboxId
        content.userInfo = ["mailboxId": mailboxId, "threadId": threadId]
        // "Time sensitive" is what the mailbox's `high` tier is for: it breaks
        // through Focus, which is exactly the promise of that setting.
        content.interruptionLevel = level == .important ? .timeSensitive : .active
        submit(id: "mail-\(threadId)", content: content)
    }

    func reminderFired(reminderId: String, mailboxId: String, threadId: String, subject: String, note: String?) {
        let content = UNMutableNotificationContent()
        content.title = "Reminder"
        content.subtitle = subject.nilIfBlank ?? "(no subject)"
        content.body = note?.nilIfBlank ?? "You asked to be reminded about this thread."
        content.sound = .default
        content.interruptionLevel = .timeSensitive
        content.filterCriteria = mailboxId
        content.userInfo = ["mailboxId": mailboxId, "threadId": threadId]
        submit(id: "reminder-\(reminderId)", content: content)
    }

    func sendFailed(draftId: String, error: String) {
        let content = UNMutableNotificationContent()
        content.title = "Scheduled send failed"
        content.body = error
        content.sound = .default
        submit(id: "send-failed-\(draftId)", content: content)
    }

    private func submit(id: String, content: UNNotificationContent) {
        let request = UNNotificationRequest(identifier: id, content: content, trigger: nil)
        UNUserNotificationCenter.current().add(request) { error in
            if let error { Self.log.error("post failed: \(error.localizedDescription, privacy: .public)") }
        }
    }

    /// Once a thread is read anywhere, its alert is stale — the hub tells every
    /// device, so this runs on `thread_read` as well as on local reads.
    func dismiss(threadId: String) {
        UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: ["mail-\(threadId)"])
        Task { await removeDelivered(threadIds: [threadId]) }
    }

    /// A pushed alert's identifier is APNs's, not `mail-<id>`; its payload
    /// names the thread.
    func removeDelivered(threadIds: Set<String>) async {
        await removeDelivered { ($0.userInfo["threadId"] as? String).map(threadIds.contains) == true }
    }

    /// "Mark all read" doesn't enumerate threads, so drop the mailbox's alerts.
    func dismissAll(mailboxId: String) async {
        await removeDelivered { $0.threadIdentifier == mailboxId }
    }

    private func removeDelivered(where matches: (UNNotificationContent) -> Bool) async {
        let center = UNUserNotificationCenter.current()
        let ids = await center.deliveredNotifications()
            .filter { matches($0.request.content) }
            .map(\.request.identifier)
        guard !ids.isEmpty else { return }
        center.removeDeliveredNotifications(withIdentifiers: ids)
    }

    func setBadge(_ count: Int) {
        UNUserNotificationCenter.current().setBadgeCount(count)
    }

    private final class Delegate: NSObject, UNUserNotificationCenterDelegate {
        weak var owner: Notifications?

        func userNotificationCenter(
            _ center: UNUserNotificationCenter,
            willPresent notification: UNNotification
        ) async -> UNNotificationPresentationOptions {
            // In-app banners still make sense: the reader may be in another
            // mailbox entirely. Not for the conversation being read.
            let threadId = notification.request.content.userInfo["threadId"] as? String
            let onScreen = await MainActor.run { owner?.visibleThreadId?() }
            if let threadId, threadId == onScreen { return [] }
            // New mail in the app's own face is already in its list; the
            // device-raised path never alerts while the app is in use either.
            if notification.request.trigger is UNPushNotificationTrigger { return [.list] }
            return [.banner, .sound, .list]
        }

        func userNotificationCenter(
            _ center: UNUserNotificationCenter,
            didReceive response: UNNotificationResponse
        ) async {
            let info = response.notification.request.content.userInfo
            guard let mailboxId = info["mailboxId"] as? String,
                  let threadId = info["threadId"] as? String
            else { return }
            await MainActor.run {
                owner?.onTap?(NotificationTap(mailboxId: mailboxId, threadId: threadId))
            }
        }
    }
}
