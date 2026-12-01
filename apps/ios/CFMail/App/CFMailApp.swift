import SwiftUI
import UIKit

@main
struct CFMailApp: App {
    @UIApplicationDelegateAdaptor private var delegate: AppDelegate
    @State private var app: AppModel
    @Environment(\.scenePhase) private var scenePhase

    /// The notification delegate must be installed before launch finishes, or
    /// the tap that launched the app is never delivered; and that tap needs a
    /// home before bootstrap has a session.
    init() {
        let app = AppModel()
        _app = State(initialValue: app)
        Notifications.shared.onTap = { [weak app] tap in app?.pendingTap = tap }
        Notifications.shared.visibleThreadId = { [weak app] in app?.mail?.openThreadId }
    }

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(app)
                .task { await app.bootstrap() }
                .tint(.accentColor)
        }
        .onChange(of: scenePhase) { _, phase in
            switch phase {
            case .active:
                app.mail?.sceneBecameActive()
                Task { await app.retryLaunch() }
            case .background:
                app.mail?.sceneWentBackground()
            default:
                break
            }
        }
        // iOS runs this when it feels like it; see BackgroundRefresh for what
        // it still does when the server pushes over APNs.
        .backgroundTask(.appRefresh(BackgroundRefresh.taskIdentifier)) {
            await BackgroundRefresh.run()
        }
    }
}

/// APNs: the device token, and the background push that says a thread was
/// read elsewhere. Alert taps go through `Notifications` like local ones.
final class AppDelegate: NSObject, UIApplicationDelegate {
    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        PushRegistration.shared.didRegister(deviceToken: deviceToken)
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: any Error) {
        PushRegistration.shared.didFailToRegister(error)
    }

    func application(
        _ application: UIApplication,
        didReceiveRemoteNotification userInfo: [AnyHashable: Any]
    ) async -> UIBackgroundFetchResult {
        guard userInfo["kind"] as? String == "read", let mailboxId = userInfo["mailboxId"] as? String
        else { return .noData }
        let threadIds = (userInfo["threadIds"] as? [String]) ?? (userInfo["threadId"] as? String).map { [$0] } ?? []
        if !threadIds.isEmpty {
            await Notifications.shared.removeDelivered(threadIds: Set(threadIds))
        } else {
            await Notifications.shared.dismissAll(mailboxId: mailboxId)
        }
        await BackgroundRefresh.refreshBadge()
        return .newData
    }
}
