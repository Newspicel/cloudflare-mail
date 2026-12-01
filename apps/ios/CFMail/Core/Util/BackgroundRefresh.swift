import BackgroundTasks
import Foundation
import OSLog

/// Opportunistic new-mail check while the app isn't running.
///
/// iOS decides when (and whether) this runs, so it is a best-effort courtesy,
/// not a delivery guarantee — the same bar the Worker holds push to. It asks
/// for unread inbox threads across every mailbox, and notifies about the ones
/// with mail newer than what an earlier run announced, or than the last time
/// the signed-in app went to the background. When the server pushes over APNs
/// those alerts are its job (`Notifications.newMail` raises nothing), and this
/// keeps the badge and the AutoFill codes current.
nonisolated enum BackgroundRefresh {
    static let taskIdentifier = "dev.newspicel.cfmail.refresh"
    private static let log = Logger(subsystem: "dev.newspicel.cfmail", category: "refresh")
    private static let sinceKey = "cfmail.notifiedSince"
    private static let configKey = "cfmail.notifyConfigs"

    /// Mail dated past this is a bad Date header (an import, an APPEND), not
    /// news: it neither alerts nor moves the mark, so it can't silence later mail.
    private static var horizon: Date { .now.addingTimeInterval(2 * 60) }

    /// Called when the signed-in app backgrounds. What it showed until now is
    /// not news; the margin covers a device clock running ahead of the server.
    static func schedule() {
        advance(to: .now.addingTimeInterval(-60))
        submit()
    }

    private static func submit() {
        let request = BGAppRefreshTaskRequest(identifier: taskIdentifier)
        request.earliestBeginDate = Date(timeIntervalSinceNow: 15 * 60)
        do {
            try BGTaskScheduler.shared.submit(request)
        } catch {
            // Simulators and devices with Background App Refresh off both throw;
            // neither is worth surfacing to the reader.
            log.debug("could not schedule: \(error.localizedDescription, privacy: .public)")
        }
    }

    static func run() async {
        await CodeVault.prune()
        guard let config = ServerConfig.load() else { return }
        CookieJar.restore()
        guard CookieJar.hasSession(for: config.baseURL) else { return }
        submit()
        let client = APIClient(baseURL: config.baseURL)
        await PushRegistration.shared.checkServer(client)

        do {
            let mailboxes = try await client.mailboxes()
            let levels = notifyLevels()
            let list = try await client.threads(
                mailboxId: APIClient.allMailboxes, view: .inbox, limit: 20, unreadOnly: true
            )
            await Notifications.shared.setBadge(mailboxes.unreadTotal)

            let current = list.threads.filter { $0.lastMsgAt <= horizon }
            if let mark = since, mark > horizon { since = .now }
            guard let watermark = since else {
                since = current.map(\.lastMsgAt).max() ?? .now
                return
            }
            var announced = 0
            // A verification code is worth a round-trip; a hundred of them is
            // not, and the refresh window is seconds long.
            var codeLookups = 0
            // Oldest first so the newest alert lands on top of the stack.
            // A thread counts again once a reply moves its lastMsgAt past the mark.
            let fresh = current.filter { $0.lastMsgAt > watermark }
            for thread in fresh.sorted(by: { $0.lastMsgAt < $1.lastMsgAt }) {
                if codeLookups < 5 {
                    codeLookups += 1
                    await captureCode(from: thread, using: client)
                }
                let level = (levels[thread.mailboxId] ?? .unsaved).level(for: thread.aiPriority)
                guard level != .none, !FocusFilterState.silences(mailboxId: thread.mailboxId) else { continue }
                await Notifications.shared.newMail(
                    threadId: thread.id,
                    mailboxId: thread.mailboxId,
                    sender: Fmt.participants(thread.participants),
                    subject: thread.subject,
                    preview: thread.aiSummary?.nilIfBlank ?? "New message",
                    level: level
                )
                announced += 1
            }
            if let newest = fresh.map(\.lastMsgAt).max() { since = newest }
            log.debug("refresh announced \(announced, privacy: .public) of \(list.threads.count, privacy: .public)")
        } catch {
            log.debug("refresh failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    /// After a push said something was read elsewhere.
    static func refreshBadge() async {
        guard let config = ServerConfig.load() else { return }
        CookieJar.restore()
        guard CookieJar.hasSession(for: config.baseURL) else { return }
        do {
            let mailboxes = try await APIClient(baseURL: config.baseURL).mailboxes()
            await Notifications.shared.setBadge(mailboxes.unreadTotal)
        } catch {
            log.debug("badge refresh failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    /// Look for a one-time code in a newly-arrived thread so it's waiting in the
    /// QuickType bar by the time the reader switches to the app asking for it.
    private static func captureCode(from thread: MailThread, using client: APIClient) async {
        do {
            let detail = try await client.thread(thread.id)
            guard let newest = detail.messages.filter(\.isInbound).max(by: { $0.date < $1.date }),
                  case let (code, domain)? = newest.verificationCode
            else { return }
            await CodeVault.add(
                VerificationCode(
                    id: UUID().uuidString,
                    code: code,
                    domain: domain,
                    service: VerificationCode.serviceName(
                        forDomain: domain, fromName: newest.fromName
                    ),
                    subject: newest.displaySubject,
                    messageId: newest.id,
                    mailboxId: newest.mailboxId,
                    receivedAt: newest.date
                )
            )
        } catch {
            log.debug("code lookup failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    /// Per-mailbox, per-priority notification style, as configured on the server
    /// (`GET /api/push/mailboxes`). Cached locally because a refresh task should
    /// spend its seconds on mail, not settings.
    static func cache(notifyConfigs: [NotifyConfig]) {
        guard let data = try? JSONEncoder().encode(notifyConfigs) else { return }
        UserDefaults.standard.set(data, forKey: configKey)
    }

    private static func notifyLevels() -> [String: NotifyConfig] {
        guard let data = UserDefaults.standard.data(forKey: configKey),
              let configs = try? JSONDecoder().decode([NotifyConfig].self, from: data)
        else { return [:] }
        return Dictionary(uniqueKeysWithValues: configs.map { ($0.mailboxId, $0) })
    }

    // ─── "Already announced" bookkeeping ────────────────────────────────────

    /// Server `lastMsgAt` of the newest mail already announced or present at
    /// the baseline; only threads past it alert.
    private static var since: Date? {
        get { UserDefaults.standard.object(forKey: sinceKey) as? Date }
        set { UserDefaults.standard.set(newValue, forKey: sinceKey) }
    }

    /// An alert the live stream raised moves the mark too, so the next run
    /// doesn't announce the same thread again. Before the baseline exists
    /// there is nothing to move: it starts at "now" anyway.
    static func noteAnnounced(lastMsgAt: Date) {
        guard since != nil, lastMsgAt <= horizon else { return }
        advance(to: lastMsgAt)
    }

    /// Forward only, except out of a mark already past the horizon.
    private static func advance(to date: Date) {
        if let mark = since, mark >= date, mark <= horizon { return }
        since = date
    }

    /// Signed out, nothing may run again or take a baseline: the next one is
    /// taken when the next signed-in session backgrounds.
    static func reset() {
        BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: taskIdentifier)
        UserDefaults.standard.removeObject(forKey: sinceKey)
        UserDefaults.standard.removeObject(forKey: configKey)
    }
}
