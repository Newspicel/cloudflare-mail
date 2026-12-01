import Foundation
import SwiftUI

nonisolated enum Fmt {
    /// List-row stamp: time for today, weekday inside the last week, day+month
    /// this year, else a short numeric date. Mirrors how Mail.app abbreviates.
    static func listDate(_ date: Date, now: Date = .now) -> String {
        let cal = Calendar.current
        let days = cal.dateComponents([.day], from: cal.startOfDay(for: date), to: cal.startOfDay(for: now)).day ?? -1
        switch days {
        case 0: return date.formatted(.dateTime.hour().minute())
        case 1: return "Yesterday"
        case 2...6: return date.formatted(.dateTime.weekday(.abbreviated))
        default: break
        }
        if cal.component(.year, from: date) == cal.component(.year, from: now) {
            return date.formatted(.dateTime.day().month(.abbreviated))
        }
        return date.formatted(.dateTime.day().month(.abbreviated).year(.twoDigits))
    }

    /// Header stamp inside an open message: "12 Sept 2026 at 14:03".
    static func messageDate(_ date: Date) -> String {
        date.formatted(date: .abbreviated, time: .shortened)
    }

    /// "in 3 hours" / "2 days ago" — used by reminders and scheduled sends.
    static func relative(_ date: Date, now: Date = .now) -> String {
        date.formatted(.relative(presentation: .named))
    }

    /// Time left on a disposable mailbox, as the web app's `formatRemaining`
    /// abbreviates it: "45s", "12m", "3h 5m", "2d 1h", or "expired".
    static func remaining(until date: Date, now: Date = .now) -> String {
        let seconds = Int(date.timeIntervalSince(now))
        if seconds <= 0 { return "expired" }
        if seconds < 60 { return "\(seconds)s" }
        let minutes = seconds / 60
        if minutes < 60 { return "\(minutes)m" }
        let hours = minutes / 60
        if hours < 24 { return "\(hours)h \(minutes % 60)m" }
        return "\(hours / 24)d \(hours % 24)h"
    }

    static func bytes(_ count: Int) -> String {
        count.formatted(.byteCount(style: .file))
    }

    /// Up to two initials for an avatar bubble, from a display name or address.
    static func initials(_ address: AddressObject) -> String {
        let source = address.name?.nilIfBlank ?? address.address
        let words = source
            .split(whereSeparator: { $0 == " " || $0 == "." || $0 == "_" || $0 == "-" })
            .filter { $0.first?.isLetter == true }
        if words.count >= 2, let a = words[0].first, let b = words[1].first {
            return String([a, b]).uppercased()
        }
        if let first = source.first(where: { $0.isLetter || $0.isNumber }) {
            return String(first).uppercased()
        }
        return "?"
    }

    /// Deterministic tint per correspondent so the same sender keeps a colour.
    static func avatarTint(_ address: String) -> Color {
        let palette: [Color] = [
            .indigo, .teal, .orange, .pink, .purple, .green, .blue, .brown, .mint, .cyan,
        ]
        var hash: UInt64 = 5381
        for byte in address.lowercased().utf8 { hash = (hash &* 33) &+ UInt64(byte) }
        return palette[Int(hash % UInt64(palette.count))]
    }

    /// Participant summary for a thread row, the way Mail abbreviates: one
    /// correspondent by full name ("Ada Lovelace"), two by first names ("Ada,
    /// Grace"), more as "Ada, Grace & 2 more".
    static func participants(_ people: [AddressObject], fallback: String = "(unknown)") -> String {
        guard !people.isEmpty else { return fallback }
        if people.count == 1 { return people[0].displayName }
        let names = people.map { person -> String in
            if let name = person.name?.nilIfBlank { return name.split(separator: " ").first.map(String.init) ?? name }
            return String(person.address.prefix(while: { $0 != "@" }))
        }
        if names.count == 2 { return names.joined(separator: ", ") }
        return "\(names[0]), \(names[1]) & \(names.count - 2) more"
    }

    /// `YYYY-MM-DD` for the search API's date filters: the calendar day the
    /// reader picked, not the UTC day that instant falls on.
    static func searchDate(_ date: Date) -> String {
        date.formatted(Date.ISO8601FormatStyle(timeZone: .current).year().month().day().dateSeparator(.dash))
    }

    /// The shared `emailAddress` check (packages/shared/src/schemas.ts
    /// `EMAIL_RE`, case-insensitive, after trimming, at most 320 characters).
    /// The server first turns a Unicode domain into punycode, so a non-ASCII
    /// letter counts as a domain letter here.
    static func isEmailAddress(_ raw: String) -> Bool {
        let address = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return address.count <= 320 && address.range(of: emailPattern, options: .regularExpression) != nil
    }

    private static let emailPattern: String = {
        let atext = #"[A-Za-z0-9_!#$%&'*+/=?^`{|}~-]+"#
        let letter = #"[A-Za-z0-9[^\x00-\x7F]]"#
        let tail = #"[-A-Za-z0-9[^\x00-\x7F]]"#
        return "^\(atext)(?:\\.\(atext))*@(?:\(letter)\(tail)*\\.)+\(tail){2,63}$"
    }()

    /// Collapse a plain-text body into a one-line preview.
    static func snippet(_ text: String, limit: Int = 200) -> String {
        let flat = text
            .replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return flat.count > limit ? String(flat.prefix(limit)) + "…" : flat
    }
}

nonisolated extension Color {
    /// `#rrggbb` as stored on labels and folders. Falls back to gray.
    init(hex: String) {
        var raw = hex.trimmingCharacters(in: .whitespaces)
        if raw.hasPrefix("#") { raw.removeFirst() }
        guard raw.count == 6, let value = UInt32(raw, radix: 16) else {
            self = .gray
            return
        }
        self.init(
            .sRGB,
            red: Double((value >> 16) & 0xFF) / 255,
            green: Double((value >> 8) & 0xFF) / 255,
            blue: Double(value & 0xFF) / 255
        )
    }
}

nonisolated extension AiCategory {
    var title: String {
        switch self {
        case .personal: "Personal"
        case .newsletter: "Newsletter"
        case .promotion: "Promotion"
        case .shipping: "Shipping"
        case .receipt: "Receipt"
        case .finance: "Finance"
        case .travel: "Travel"
        case .social: "Social"
        case .security: "Security"
        case .update: "Update"
        case .notification: "Notification"
        case .calendar: "Calendar"
        case .other: "Other"
        }
    }

    var symbol: String {
        switch self {
        case .personal: "person"
        case .newsletter: "newspaper"
        case .promotion: "tag"
        case .shipping: "shippingbox"
        case .receipt: "receipt"
        case .finance: "creditcard"
        case .travel: "airplane"
        case .social: "bubble.left.and.bubble.right"
        case .security: "lock.shield"
        case .update: "arrow.trianglehead.2.clockwise"
        case .notification: "bell"
        case .calendar: "calendar"
        case .other: "envelope"
        }
    }

    var tint: Color {
        switch self {
        case .personal: .blue
        case .newsletter: .indigo
        case .promotion: .pink
        case .shipping: .orange
        case .receipt: .teal
        case .finance: .green
        case .travel: .cyan
        case .social: .purple
        case .security: .red
        case .update: .gray
        case .notification: .yellow
        case .calendar: .mint
        case .other: .secondary
        }
    }
}

nonisolated extension MailboxType {
    var symbol: String {
        switch self {
        case .personal: "person.crop.circle"
        case .group: "person.2"
        case .service: "gearshape.2"
        case .temp: "clock.badge.exclamationmark"
        }
    }

    var title: String {
        switch self {
        case .personal: "Personal"
        case .group: "Shared"
        case .service: "Service"
        case .temp: "Disposable"
        }
    }
}
