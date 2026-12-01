import Foundation

/// The composer's body formats, rendered for the wire the way the web composer
/// does: Markdown goes out as its source plus rendered HTML, and a rich-text
/// draft from the web (whose body is HTML) is read back as plain text because
/// this editor can't show or keep the markup.
enum ComposeBody {
    /// GFM with line breaks kept (the web renders with `marked`, `breaks: true`).
    /// Raw HTML in the source is escaped rather than passed through.
    static func html(fromMarkdown source: String) -> String? {
        guard source.nilIfBlank != nil,
              let parsed = try? AttributedString(
                  markdown: source,
                  options: .init(interpretedSyntax: .full, failurePolicy: .returnPartiallyParsedIfPossible)
              )
        else { return nil }

        var out = ""
        var open: [PresentationIntent.IntentType] = []
        for run in parsed.runs {
            let blocks = Array((run.presentationIntent?.components ?? []).reversed())
            var shared = 0
            while shared < open.count, shared < blocks.count, open[shared].identity == blocks[shared].identity {
                shared += 1
            }
            for block in open[shared...].reversed() { out += closing(block.kind) }
            for block in blocks[shared...] { out += opening(block.kind) }
            open = blocks
            if blocks.contains(where: { if case .thematicBreak = $0.kind { true } else { false } }) { continue }

            let text = String(parsed.characters[run.range])
            let inline = run.inlinePresentationIntent ?? []
            if inline.contains(.lineBreak) || inline.contains(.softBreak) {
                out += "<br>"
                continue
            }
            if blocks.contains(where: { if case .codeBlock = $0.kind { true } else { false } }) {
                out += escape(text)
                continue
            }
            if let src = run.imageURL, isSafe(src) {
                out += "<img src=\"\(escape(src.absoluteString))\" alt=\"\(escape(text))\">"
                continue
            }
            var tags: [String] = []
            if let link = run.link, isSafe(link) {
                out += "<a href=\"\(escape(link.absoluteString))\">"
                tags.append("a")
            }
            for (flag, tag) in [(InlinePresentationIntent.stronglyEmphasized, "strong"), (.emphasized, "em"),
                                (.strikethrough, "del"), (.code, "code")] where inline.contains(flag) {
                out += "<\(tag)>"
                tags.append(tag)
            }
            out += escape(text).replacingOccurrences(of: "\n", with: "<br>")
            for tag in tags.reversed() { out += "</\(tag)>" }
        }
        for block in open.reversed() { out += closing(block.kind) }
        return out
    }

    /// Whether a body holds real markup (the web editor always emits block
    /// tags), as opposed to plain text that merely contains angle brackets.
    static func isMarkup(_ body: String) -> Bool {
        body.range(
            of: #"</?(p|div|br|ul|ol|li|h[1-6]|blockquote|pre|span|a|strong|em|b|i|u|s|code|img|hr|table|tr|td)(\s[^<>]*)?/?>"#,
            options: [.regularExpression, .caseInsensitive]
        ) != nil
    }

    /// Plain text from a rich-text draft body: block ends become line breaks,
    /// list items get a bullet, tags drop, entities decode.
    static func text(fromHTML html: String) -> String {
        var s = html.replacingOccurrences(
            of: #"<(script|style)[^>]*>[\s\S]*?</\1>"#, with: "", options: [.regularExpression, .caseInsensitive]
        )
        s = s.replacingOccurrences(of: #"<br\s*/?>"#, with: "\n", options: [.regularExpression, .caseInsensitive])
        s = s.replacingOccurrences(of: #"<li(\s[^>]*)?>"#, with: "• ", options: [.regularExpression, .caseInsensitive])
        s = s.replacingOccurrences(
            of: #"</(p|div|h[1-6]|li|blockquote|pre|tr)>"#, with: "\n", options: [.regularExpression, .caseInsensitive]
        )
        s = s.replacingOccurrences(of: #"<[^>]+>"#, with: "", options: .regularExpression)
        s = decodeEntities(s)
        s = s.replacingOccurrences(of: #"\n{3,}"#, with: "\n\n", options: .regularExpression)
        return s.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func opening(_ kind: PresentationIntent.Kind) -> String {
        switch kind {
        case .paragraph: "<p>"
        case .header(let level): "<h\(level)>"
        case .orderedList: "<ol>"
        case .unorderedList: "<ul>"
        case .listItem: "<li>"
        case .codeBlock: "<pre><code>"
        case .blockQuote: "<blockquote>"
        case .thematicBreak: "<hr>"
        case .table: "<table>"
        case .tableHeaderRow, .tableRow: "<tr>"
        case .tableCell: "<td>"
        @unknown default: ""
        }
    }

    private static func closing(_ kind: PresentationIntent.Kind) -> String {
        switch kind {
        case .paragraph: "</p>"
        case .header(let level): "</h\(level)>"
        case .orderedList: "</ol>"
        case .unorderedList: "</ul>"
        case .listItem: "</li>"
        case .codeBlock: "</code></pre>"
        case .blockQuote: "</blockquote>"
        case .thematicBreak: ""
        case .table: "</table>"
        case .tableHeaderRow, .tableRow: "</tr>"
        case .tableCell: "</td>"
        @unknown default: ""
        }
    }

    private static func isSafe(_ url: URL) -> Bool {
        ["http", "https", "mailto"].contains(url.scheme?.lowercased() ?? "")
    }

    private static func escape(_ s: String) -> String {
        s.replacingOccurrences(of: "&", with: "&amp;")
            .replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;")
            .replacingOccurrences(of: "\"", with: "&quot;")
    }

    private static func decodeEntities(_ s: String) -> String {
        let named = ["amp": "&", "lt": "<", "gt": ">", "quot": "\"", "apos": "'", "nbsp": " "]
        guard let regex = try? NSRegularExpression(pattern: "&(#[0-9]+|#x[0-9a-fA-F]+|[a-zA-Z]+);") else { return s }
        var out = ""
        var cursor = s.startIndex
        for match in regex.matches(in: s, range: NSRange(s.startIndex..., in: s)) {
            guard let whole = Range(match.range, in: s), let name = Range(match.range(at: 1), in: s) else { continue }
            out += s[cursor..<whole.lowerBound]
            let entity = String(s[name])
            let scalar: Unicode.Scalar? =
                entity.hasPrefix("#x") ? UInt32(entity.dropFirst(2), radix: 16).flatMap(Unicode.Scalar.init)
                : entity.hasPrefix("#") ? UInt32(entity.dropFirst()).flatMap(Unicode.Scalar.init)
                : nil
            out += scalar.map { String(Character($0)) } ?? named[entity.lowercased()] ?? String(s[whole])
            cursor = whole.upperBound
        }
        out += s[cursor...]
        return out
    }
}
