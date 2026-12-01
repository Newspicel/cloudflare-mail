import Foundation
import SwiftUI
import UserNotifications

/// A transient message shown over the UI. Errors linger; confirmations don't.
struct Banner: Identifiable, Equatable {
    enum Kind: Equatable { case info, success, failure }

    let id = UUID()
    var text: String
    var kind: Kind = .info
    var undo: UndoAction?

    struct UndoAction: Equatable {
        let id = UUID()
        var title: String
        static func == (a: UndoAction, b: UndoAction) -> Bool { a.id == b.id }
    }

    var symbol: String {
        switch kind {
        case .info: "info.circle.fill"
        case .success: "checkmark.circle.fill"
        case .failure: "exclamationmark.triangle.fill"
        }
    }

    var tint: Color {
        switch kind {
        case .info: .accentColor
        case .success: .green
        case .failure: .red
        }
    }
}

/// Session and routing: which instance we talk to, who is signed in, and what
/// the root view should be showing.
@Observable
final class AppModel {
    enum Phase: Equatable {
        case launching
        /// No instance configured yet — the app is useless without one.
        case needsServer
        case signedOut
        /// Password accepted, Better Auth wants the second factor.
        case twoFactor
        /// The session cookie is there but the server couldn't be reached to
        /// confirm it; nothing about the account is known to be wrong.
        case unreachable
        case ready
    }

    private(set) var phase: Phase = .launching
    private(set) var server: ServerConfig?
    private(set) var client: APIClient?
    private(set) var user: MeUser?
    private(set) var mail: MailStore?
    /// Why the last launch probe failed, shown on the `.unreachable` screen.
    private(set) var launchError: String?

    var prefs: UserPrefs = .empty
    var banner: Banner?
    /// Set by a notification tap; the root view consumes it and navigates.
    var pendingTap: NotificationTap?

    private var bannerDismissTask: Task<Void, Never>?
    private var prefsWrite: Task<Void, Never>?
    /// Every window's root view asks to bootstrap; only the first one does.
    private var didBootstrap = false
    private var undoHandler: (@MainActor @Sendable () async -> Void)?

    // ─── Launch ─────────────────────────────────────────────────────────────

    func bootstrap() async {
        guard !didBootstrap else { return }
        didBootstrap = true
        guard let config = ServerConfig.load() else {
            phase = .needsServer
            return
        }
        server = config
        // Installs from before the notification extension have no shared copy.
        config.save()
        CookieJar.restore()
        let client = APIClient(baseURL: config.baseURL)
        self.client = client
        await resumeSession(with: client)
    }

    private func resumeSession(with client: APIClient) async {
        guard CookieJar.hasSession(for: client.baseURL) else {
            phase = .signedOut
            return
        }
        do {
            guard let user = try await Self.probe(client) else {
                phase = .signedOut
                return
            }
            launchError = nil
            await enterApp(user: user, client: client)
        } catch let error as APIError where error.isAuthFailure {
            phase = .signedOut
        } catch {
            // A cold start with no network shouldn't dump the reader back to a
            // login form — the cookie is still good.
            launchError = error.localizedDescription
            phase = .unreachable
        }
    }

    /// `me()` rides a session that waits for connectivity with no resource
    /// timeout, which offline would leave the launch screen spinning forever.
    private static func probe(_ client: APIClient) async throws -> MeUser? {
        try await withThrowingTaskGroup(of: MeUser?.self) { group in
            group.addTask { try await client.me() }
            group.addTask {
                try await Task.sleep(for: .seconds(20))
                throw APIError.transport("Couldn't reach the server.")
            }
            defer { group.cancelAll() }
            return try await group.next() ?? nil
        }
    }

    /// Ask the server again after `.unreachable`, from the retry button or a
    /// return to the foreground.
    func retryLaunch() async {
        guard phase == .unreachable, let client else { return }
        phase = .launching
        await resumeSession(with: client)
    }

    private func enterApp(user: MeUser, client: APIClient) async {
        self.user = user
        prefs = UserPrefs.parse(user.preferences)
        BimiStore.shared.configure(client: client)
        mail?.stop()
        let store = MailStore(client: client, app: self)
        mail = store
        phase = .ready
        Task { await PushRegistration.shared.start(client: client) }
        await store.start()
    }

    // ─── Instance + credentials ─────────────────────────────────────────────

    func useServer(_ input: String) async throws {
        guard let url = ServerConfig.normalize(input) else {
            throw APIError.transport("That doesn't look like a server address.")
        }
        let candidate = APIClient(baseURL: url)
        // Probe before committing: a typo should fail here, not on the next screen.
        struct Health: Decodable { var ok: Bool }
        let health: Health = try await candidate.get("api/health")
        guard health.ok else { throw APIError.transport("That server isn't a cfmail instance.") }

        let config = ServerConfig(baseURL: url)
        config.save()
        server = config
        client = candidate
        await resumeSession(with: candidate)
    }

    func forgetServer() {
        signOut()
        ServerConfig.clear()
        server = nil
        client = nil
        phase = .needsServer
    }

    func signIn(email: String, password: String) async throws {
        guard let client else { throw APIError.noServer }
        switch try await client.signIn(email: email, password: password) {
        case .needsTwoFactor:
            phase = .twoFactor
        case .signedIn:
            guard let user = try await client.me() else { throw APIError.unauthorized(nil) }
            await enterApp(user: user, client: client)
        }
    }

    func verifyTwoFactor(code: String, isBackupCode: Bool) async throws {
        guard let client else { throw APIError.noServer }
        if isBackupCode {
            try await client.verifyBackupCode(code: code)
        } else {
            try await client.verifyTotp(code: code)
        }
        guard let user = try await client.me() else { throw APIError.unauthorized(nil) }
        await enterApp(user: user, client: client)
    }

    func cancelTwoFactor() {
        phase = .signedOut
    }

    /// Final the moment it returns: the session, everything shared with the
    /// extensions and the caches are gone, and the device takes no pushes.
    /// What the server and the system still need to hear follows, bounded and
    /// best-effort, with the ended session's cookies.
    func signOut() {
        let client = client
        let cookies = client.flatMap { HTTPCookieStorage.shared.cookies(for: $0.baseURL) } ?? []
        let push = PushRegistration.shared.signOut(client: client)
        mail?.stop()
        CookieJar.clear(for: server?.baseURL)
        BackgroundRefresh.reset()
        MailboxSnapshot.clear()
        SpotlightIndex.clear()
        BimiStore.shared.reset()
        CodeVault.clear()
        Notifications.shared.setBadge(0)
        let center = UNUserNotificationCenter.current()
        center.removeAllDeliveredNotifications()
        center.removeAllPendingNotificationRequests()
        pendingTap = nil
        mail = nil
        user = nil
        prefs = .empty
        phase = server == nil ? .needsServer : .signedOut
        guard let client, !cookies.isEmpty else { return }
        Task {
            // The token goes first: removing it needs no session, but a
            // registration still in flight does.
            await push.value
            _ = await withDeadline(.seconds(15), or: false) {
                (try? await client.signOut(cookies: cookies)) != nil
            }
        }
    }

    /// Any request can come back 401 if the session was revoked server-side.
    func handle(_ error: any Error) {
        if let apiError = error as? APIError, apiError.isAuthFailure {
            signOut()
            show("Your session expired. Sign in again.", kind: .failure)
            return
        }
        if error is CancellationError { return }
        show(error.localizedDescription, kind: .failure)
    }

    // ─── Preferences ────────────────────────────────────────────────────────

    /// The stored blob is shared with the web app, which keeps keys iOS has no
    /// model for and may have written since this launch, so only the keys this
    /// change touched go out, and the server merges them into its own copy.
    /// Writes go out in order so a late older one can't undo a newer one. A
    /// failed one is rolled back to the server's value, unless the reader has
    /// changed that key again since.
    func updatePrefs(_ mutate: (inout UserPrefs) -> Void) {
        var next = prefs
        mutate(&next)
        guard next != prefs, let client, let uid = user?.id else { return }
        let patch = next.mergePatch(from: prefs)
        guard let body = try? JSONSerialization.data(withJSONObject: patch) else { return }
        let keys = Set(patch.keys)
        prefs = next
        let previous = prefsWrite
        prefsWrite = Task {
            await previous?.value
            do {
                let merged = try await client.updatePreferences(body)
                if user?.id == uid { user?.preferences = merged }
            } catch {
                if user?.id == uid {
                    let changedSince = prefs.mergePatch(from: next)
                    let revert = UserPrefs.parse(user?.preferences).mergePatch(from: next)
                        .filter { keys.contains($0.key) && changedSince[$0.key] == nil }
                    prefs = prefs.applying(revert)
                }
                handle(error)
            }
        }
    }

    func updateDisplayName(_ name: String) async {
        guard let client, let trimmed = name.nilIfBlank else { return }
        do {
            try await client.updateProfile(name: trimmed)
            user?.name = trimmed
            show("Name updated.", kind: .success)
        } catch {
            handle(error)
        }
    }

    // ─── Banners ────────────────────────────────────────────────────────────

    func show(_ text: String, kind: Banner.Kind = .info, undo: (@MainActor @Sendable () async -> Void)? = nil) {
        undoHandler = undo
        banner = Banner(
            text: text, kind: kind,
            undo: undo == nil ? nil : Banner.UndoAction(title: "Undo")
        )
        bannerDismissTask?.cancel()
        bannerDismissTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(kind == .failure ? 6 : 4))
            guard !Task.isCancelled else { return }
            self?.banner = nil
            self?.undoHandler = nil
        }
    }

    func dismissBanner() {
        bannerDismissTask?.cancel()
        banner = nil
        undoHandler = nil
    }

    func performUndo() {
        guard let handler = undoHandler else { return }
        dismissBanner()
        Task { await handler() }
    }
}
