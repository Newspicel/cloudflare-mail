import SwiftUI

@main
struct CFMailApp: App {
    @State private var app: AppModel
    @Environment(\.scenePhase) private var scenePhase

    /// The notification delegate must be installed before launch finishes, or
    /// the tap that launched the app is never delivered; and that tap needs a
    /// home before bootstrap has a session.
    init() {
        let app = AppModel()
        _app = State(initialValue: app)
        Notifications.shared.onTap = { [weak app] tap in app?.pendingTap = tap }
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
        // iOS runs this when it feels like it; see BackgroundRefresh for why the
        // app polls at all rather than riding the Worker's Web Push.
        .backgroundTask(.appRefresh(BackgroundRefresh.taskIdentifier)) {
            await BackgroundRefresh.run()
        }
    }
}
