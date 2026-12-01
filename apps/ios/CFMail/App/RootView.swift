import CoreSpotlight
import SwiftUI

struct RootView: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        ZStack {
            switch app.phase {
            case .launching:
                LaunchView()
            case .needsServer:
                ServerSetupView()
            case .signedOut:
                SignInView()
            case .twoFactor:
                TwoFactorView()
            case .unreachable:
                UnreachableView()
            case .ready:
                if let mail = app.mail {
                    MailHomeView()
                        .environment(mail)
                } else {
                    LaunchView()
                }
            }
        }
        .animation(.smooth(duration: 0.28), value: app.phase)
        // Lifted clear of the bottom toolbar once the mail UI is up.
        .bannerHost(bottomPadding: app.phase == .ready ? 72 : 12)
        // Handled here, not on the mail UI: a cold launch delivers the
        // activity before bootstrap has built it. MailHomeView opens the route.
        .onContinueUserActivity(CSSearchableItemActionType) { activity in
            guard let identifier = activity.userInfo?[CSSearchableItemActivityIdentifier] as? String,
                  let found = SpotlightIndex.parse(identifier: identifier)
            else { return }
            app.pendingTap = NotificationTap(mailboxId: found.mailboxId, threadId: found.threadId)
        }
        .onContinueUserActivity(ThreadActivity.type) { activity in
            guard let found = ThreadActivity.parse(activity) else { return }
            app.pendingTap = NotificationTap(mailboxId: found.mailboxId, threadId: found.threadId)
        }
    }
}

private struct LaunchView: View {
    var body: some View {
        VStack(spacing: 18) {
            AppMark(size: 64)
            ProgressView().controlSize(.small)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color(.systemGroupedBackground))
    }
}

/// Signed in, but the server couldn't confirm it — keep the session and offer
/// another try rather than a sign-in form that can't work offline either.
private struct UnreachableView: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        AuthScaffold(title: "Can't reach your server", subtitle: app.server?.baseURL.host()) {
            VStack(alignment: .leading, spacing: 16) {
                FormError(message: app.launchError)

                Button {
                    Task { await app.retryLaunch() }
                } label: {
                    Text("Try again").frame(maxWidth: .infinity)
                }
                .accessibilityIdentifier("unreachable.retry")
                .buttonStyle(.glassProminent)
                .controlSize(.large)

                HStack {
                    Button("Sign out") { Task { await app.signOut() } }
                    Spacer()
                    Button("Change server") { Task { await app.forgetServer() } }
                }
                .font(.footnote)
            }
        }
    }
}

/// The app's envelope-and-cloud mark, drawn rather than shipped as an asset so
/// it scales cleanly wherever it's used in-app.
struct AppMark: View {
    var size: CGFloat = 56

    var body: some View {
        RoundedRectangle(cornerRadius: size * 0.23, style: .continuous)
            .fill(
                LinearGradient(
                    colors: [Color(hex: "#F98A13"), Color(hex: "#EC4F16")],
                    startPoint: .topLeading, endPoint: .bottomTrailing
                )
            )
            .overlay {
                Image(systemName: "envelope.fill")
                    .font(.system(size: size * 0.42, weight: .medium))
                    .foregroundStyle(.white)
            }
            .frame(width: size, height: size)
            .shadow(color: .black.opacity(0.16), radius: size * 0.08, y: size * 0.04)
            .accessibilityHidden(true)
    }
}

/// Shared chrome for the three pre-session screens.
struct AuthScaffold<Content: View>: View {
    let title: String
    var subtitle: String?
    @ViewBuilder var content: Content

    var body: some View {
        ScrollView {
            VStack(spacing: 0) {
                Spacer(minLength: 40)
                VStack(alignment: .leading, spacing: 22) {
                    VStack(alignment: .leading, spacing: 14) {
                        AppMark()
                        VStack(alignment: .leading, spacing: 4) {
                            Text(title)
                                .font(.largeTitle.bold())
                                .lineLimit(2)
                                .minimumScaleFactor(0.8)
                            if let subtitle {
                                Text(subtitle)
                                    .font(.subheadline)
                                    .foregroundStyle(.secondary)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        }
                    }
                    content
                }
                .padding(24)
                .frame(maxWidth: 460)
                Spacer(minLength: 40)
            }
            .frame(maxWidth: .infinity)
        }
        .background(Color(.systemGroupedBackground))
        .scrollDismissesKeyboard(.interactively)
    }
}

/// Error text under a form. Kept as a view so every auth screen shows failures
/// the same way.
struct FormError: View {
    let message: String?

    var body: some View {
        if let message {
            Label(message, systemImage: "exclamationmark.triangle.fill")
                .font(.footnote)
                .foregroundStyle(.red)
                .fixedSize(horizontal: false, vertical: true)
                .transition(.opacity)
        }
    }
}
