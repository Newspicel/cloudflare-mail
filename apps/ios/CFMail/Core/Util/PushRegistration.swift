import Foundation
import OSLog
import UIKit
import UserNotifications

/// This device's APNs registration with the server.
///
/// When the server has an APNs key and this device is registered with it, new
/// mail is alerted by push (the notification extension fills in the wording),
/// and the app raises no new-mail alerts of its own, so each message alerts
/// once. Otherwise the local path (event stream, background refresh) stays.
///
/// A registration belongs to the session it was started for and never lands
/// in another. Signing out stops pushes on the device itself, whatever the
/// server says; a token the server may still hold for a session that has
/// ended is remembered until the server confirms it gone, and the next
/// sign-in, whoever's, removes it. Removal needs no session: holding the
/// token is the proof.
@MainActor
final class PushRegistration {
    static let shared = PushRegistration()
    nonisolated private static let log = Logger(subsystem: "dev.newspicel.cfmail", category: "push")
    private static let stateKey = "cfmail.apns"

    nonisolated struct State: Codable, Equatable {
        var token: String?
        var active = false
        var orphaned: [String] = []
    }

    private(set) var state: State {
        didSet {
            guard state != oldValue, let data = try? JSONEncoder().encode(state) else { return }
            defaults.set(data, forKey: Self.stateKey)
        }
    }

    private let defaults: UserDefaults
    private let setRemote: @MainActor (Bool) -> Void
    /// Nil while signed out.
    private var session: (id: UUID, client: APIClient)?
    /// Server calls run one after another, so a removal can't overtake the
    /// registration it undoes.
    private var queue: Task<Void, Never>?

    init(
        defaults: UserDefaults = .standard,
        setRemote: @escaping @MainActor (Bool) -> Void = { on in
            if on {
                UIApplication.shared.registerForRemoteNotifications()
            } else {
                UIApplication.shared.unregisterForRemoteNotifications()
            }
        }
    ) {
        self.defaults = defaults
        self.setRemote = setRemote
        state = defaults.data(forKey: Self.stateKey)
            .flatMap { try? JSONDecoder().decode(State.self, from: $0) } ?? State()
    }

    /// Whether the server delivers this device's new-mail alerts.
    var suppressesLocalMailAlerts: Bool { state.active }

    /// On every launch with a session, and after sign-in.
    func start(client: APIClient) async {
        let id = begin(client: client)
        if await servesThisApp(client) == false { state.active = false }
        guard session?.id == id, await Self.remoteAllowed() else { return }
        setRemote(true)
    }

    /// An admin can add, change or remove the key at any time: back in the
    /// foreground and on every background refresh, alerts go back to the
    /// device unless the server pushes to this app, and a device that isn't
    /// registered yet registers once it does.
    func checkServer(_ client: APIClient) async {
        switch await servesThisApp(client) {
        case false?:
            state.active = false
        case true? where !state.active && session != nil:
            if await Self.remoteAllowed(), session != nil { setRemote(true) }
        default:
            break
        }
    }

    /// Nil when the server couldn't be asked.
    private func servesThisApp(_ client: APIClient) async -> Bool? {
        guard let config = try? await client.pushConfig() else { return nil }
        return config.apnsTopic != nil && config.apnsTopic == Bundle.main.bundleIdentifier
    }

    /// The session registrations belong to from now on. It first removes
    /// what ended sessions may have left on the server.
    @discardableResult
    func begin(client: APIClient) -> UUID {
        let id = UUID()
        session = (id, client)
        enqueue { [self] in
            for token in state.orphaned {
                guard session?.id == id else { return }
                await forget(token, with: client)
            }
        }
        return id
    }

    /// The reader just allowed notifications.
    func authorizationGranted() {
        guard session != nil else { return }
        setRemote(true)
    }

    func didRegister(deviceToken: Data) {
        guard let (id, client) = session else { return }
        let token = deviceToken.map { String(format: "%02x", $0) }.joined()
        state.token = token
        enqueue { [self] in
            guard session?.id == id,
                  let device = await Self.call({ try await Self.register(token, with: client) })
            else { return }
            if session?.id == id {
                state.active = device.active
            } else {
                orphan(token)
            }
        }
    }

    /// The server may still push to the token it had, so local alerts stay
    /// as they were rather than doubling up.
    func didFailToRegister(_ error: any Error) {
        Self.log.error("APNs registration failed: \(error.localizedDescription, privacy: .public)")
    }

    /// Immediate: nothing registers for the ended session from here on and the
    /// device stops taking pushes. The returned task asks `client`'s server to
    /// drop the token, after any registration still in flight.
    @discardableResult
    func signOut(client: APIClient?) -> Task<Void, Never> {
        session = nil
        setRemote(false)
        let token = state.token
        if let token { orphan(token) }
        state.token = nil
        state.active = false
        return enqueue { [self] in
            guard let client, let token else { return }
            await forget(token, with: client)
        }
    }

    private func forget(_ token: String, with client: APIClient) async {
        guard await Self.call({ try await client.forgetPushDevice(token: token) }) != nil else { return }
        state.orphaned.removeAll { $0 == token }
    }

    private func orphan(_ token: String) {
        if !state.orphaned.contains(token) { state.orphaned.append(token) }
    }

    @discardableResult
    private func enqueue(_ work: @escaping @MainActor () async -> Void) -> Task<Void, Never> {
        let previous = queue
        let task = Task { @MainActor in
            await previous?.value
            await work()
        }
        queue = task
        return task
    }

    private nonisolated static func register(_ token: String, with client: APIClient) async throws -> PushDevice {
        try await client.registerPushDevice(
            token: token, environment: environment(), bundleId: Bundle.main.bundleIdentifier ?? ""
        )
    }

    /// Nil when it failed or took too long, so the queue behind it moves on.
    private nonisolated static func call<T: Sendable>(_ work: @escaping @Sendable () async throws -> T) async -> T? {
        await withDeadline(.seconds(15), or: nil) {
            do {
                return try await work()
            } catch {
                log.error("push device call failed: \(error.localizedDescription, privacy: .public)")
                return nil
            }
        }
    }

    private static func remoteAllowed() async -> Bool {
        allowsRemote(await UNUserNotificationCenter.current().notificationSettings().authorizationStatus)
    }

    nonisolated static func allowsRemote(_ status: UNAuthorizationStatus) -> Bool {
        status == .authorized || status == .provisional || status == .ephemeral
    }

    /// The APNs host the token belongs to. A development-signed build carries
    /// `aps-environment = development` in its embedded profile; everything else
    /// (App Store, TestFlight) is production. Wrong either way only costs one
    /// launch: the server drops a token APNs rejects, and the next launch
    /// registers again.
    nonisolated static func environment(
        profile: Data? = Bundle.main.url(forResource: "embedded", withExtension: "mobileprovision")
            .flatMap { try? Data(contentsOf: $0) }
    ) -> String {
        guard let profile,
              let start = profile.range(of: Data("<?xml".utf8)),
              let end = profile.range(of: Data("</plist>".utf8), in: start.lowerBound..<profile.endIndex),
              let plist = try? PropertyListSerialization.propertyList(
                  from: profile[start.lowerBound..<end.upperBound], format: nil
              ) as? [String: Any],
              let entitlements = plist["Entitlements"] as? [String: Any]
        else { return "production" }
        return entitlements["aps-environment"] as? String == "development" ? "development" : "production"
    }
}
