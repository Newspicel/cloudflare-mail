import SwiftUI

/// Counts what a rule matches in the mail already there, then applies it on
/// confirmation. Closing the sheet stops a run before its next batch.
struct RuleRunSheet: View {
    @Environment(AppModel.self) private var app
    @Environment(MailStore.self) private var mail
    @Environment(\.dismiss) private var dismiss

    let rule: Rule
    let describe: (RuleAction) -> String

    private enum Phase: Equatable {
        case counting, ready, running
        case failed(String)
    }

    @State private var phase = Phase.counting
    @State private var total = RuleRunTotal()
    @State private var attempt = 0
    @State private var run: Task<Void, Never>?

    private var applied: [RuleAction] { rule.actions.filter(\.runsOnExistingMail) }
    private var skipped: [RuleAction] {
        rule.actions.filter { !$0.runsOnExistingMail && $0 != .stopProcessing }
    }
    private var wholeConversation: Bool {
        applied.contains { ["moveFolder", "markSpam"].contains($0.typeName) }
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    status
                    LabeledContent("Actions", value: applied.map(describe).joined(separator: ", "))
                } header: {
                    Text(rule.name)
                } footer: {
                    Text(footnote)
                }
                if case .failed = phase {
                    Button("Try again") { attempt += 1 }
                }
            }
            .navigationTitle("Run on existing mail")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(phase == .running ? "Stop" : "Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Run") { run = Task { await apply() } }
                        .disabled(phase != .ready || total.matched == 0)
                }
            }
        }
        .task(id: attempt) { await count() }
        .onDisappear { run?.cancel() }
    }

    @ViewBuilder
    private var status: some View {
        switch phase {
        case .counting:
            HStack(spacing: 10) {
                ProgressView()
                Text("Checking mail… \(total.matched) matched so far")
            }
        case .ready:
            Text(total.matched == 0 ? "None of \(total.scanned) messages match" : "\(total.matched) of \(total.scanned) messages match")
        case .running:
            HStack(spacing: 10) {
                ProgressView()
                Text("Applied to \(total.matched) so far")
            }
        case .failed(let message):
            Text(message).foregroundStyle(.red)
        }
    }

    private var footnote: String {
        var lines = ["Applies to mail already in this mailbox. Spam and Trash are left alone. This can't be undone in one step."]
        if wholeConversation { lines.append("Filing and marking as spam apply to the whole conversation.") }
        if !skipped.isEmpty {
            lines.append("Skipped for existing mail: \(skipped.map(describe).joined(separator: ", ")).")
        }
        return lines.joined(separator: " ")
    }

    private func count() async {
        phase = .counting
        total = RuleRunTotal()
        await walk(dryRun: true) { phase = .ready }
    }

    private func apply() async {
        phase = .running
        total = RuleRunTotal()
        await walk(dryRun: false) {
            app.show("Applied to \(total.matched) message\(total.matched == 1 ? "" : "s").", kind: .success)
            dismiss()
        }
        await mail.refreshCatalogue()
    }

    private func walk(dryRun: Bool, then done: () -> Void) async {
        do {
            total = try await RuleRunTotal.walk(
                step: { try await mail.client.runRule(rule.id, dryRun: dryRun, cursor: $0) },
                onProgress: { total = $0 }
            )
            done()
        } catch {
            guard !Task.isCancelled else { return }
            phase = .failed((error as? APIError)?.errorDescription ?? error.localizedDescription)
        }
    }
}
