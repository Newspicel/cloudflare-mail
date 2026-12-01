import Foundation
import OSLog

/// What the realtime connection reports back.
nonisolated enum StreamSignal: Sendable {
    case connected
    case disconnected
    case unauthorized
    case event(HubEvent)
}

/// SSE client for `GET /api/stream`.
///
/// Invariant 3 of the project: realtime is SSE via the `UserHub` Durable
/// Object — no websockets, no polling. The stream reconnects with backoff and
/// keeps running until the consuming task is cancelled.
nonisolated struct EventStream: Sendable {
    let client: APIClient
    private static let log = Logger(subsystem: "dev.newspicel.cfmail", category: "stream")
    /// `UserHub` pings every 25s, so this much silence means a flow a
    /// middlebox dropped without a reset: the request would never end on its own.
    private static let silenceLimit: Duration = .seconds(60)
    /// The Worker's last word before it drops the stream (shared
    /// `STREAM_RECONNECT`, a deploy say): reopen at once, nothing went wrong.
    private static let reconnectEvent = "reconnect"

    func signals() -> AsyncStream<StreamSignal> {
        AsyncStream(bufferingPolicy: .bufferingNewest(64)) { continuation in
            let task = Task {
                var reconnect: Duration = .seconds(1)
                var backoff = reconnect
                while !Task.isCancelled {
                    var parser = SSEParser()
                    do {
                        let (bytes, _) = try await client.eventBytes()
                        backoff = reconnect
                        continuation.yield(.connected)
                        let heard = OSAllocatedUnfairLock(initialState: ContinuousClock.now)
                        let request = bytes.task
                        let watchdog = Task {
                            while !Task.isCancelled {
                                try await Task.sleep(for: .seconds(15))
                                if heard.withLock({ $0 }).duration(to: .now) > Self.silenceLimit {
                                    request.cancel()
                                    return
                                }
                            }
                        }
                        defer { watchdog.cancel() }
                        // Bytes, not `lines`: that skips the blank line that
                        // ends an event. The JSON carries its own `type`; an
                        // event name this build doesn't know is skipped.
                        var reopen = false
                        for try await byte in bytes {
                            if Task.isCancelled { break }
                            heard.withLock { $0 = .now }
                            guard let message = parser.push(byte) else { continue }
                            if message.event == Self.reconnectEvent {
                                reopen = true
                                break
                            }
                            guard let event = HubEvent.parse(Data(message.data.utf8)) else { continue }
                            continuation.yield(.event(event))
                        }
                        if reopen {
                            request.cancel()
                            continue
                        }
                        continuation.yield(.disconnected)
                    } catch _ where Task.isCancelled {
                        break
                    } catch let error as APIError where error.isAuthFailure {
                        continuation.yield(.unauthorized)
                        break
                    } catch {
                        Self.log.debug("stream dropped: \(error.localizedDescription, privacy: .public)")
                        continuation.yield(.disconnected)
                    }

                    if let retry = parser.retry {
                        reconnect = retry
                        backoff = retry
                    }
                    if Task.isCancelled { break }
                    try? await Task.sleep(for: backoff)
                    backoff = min(backoff * 2, .seconds(30))
                }
                continuation.finish()
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }
}

/// Server-sent events framing, as EventSource reads it: lines end in LF, CR or
/// CRLF; fields gather until a blank line dispatches them; `:` starts a
/// comment; `retry:` sets the reconnection delay.
nonisolated struct SSEParser: Sendable {
    struct Message: Equatable, Sendable {
        var event: String
        var data: String
    }

    /// The server's reconnection delay, once it has sent one.
    private(set) var retry: Duration?
    private var line: [UInt8] = []
    private var afterCR = false
    private var data: [String] = []
    private var event = ""

    mutating func push(_ byte: UInt8) -> Message? {
        switch byte {
        case UInt8(ascii: "\n") where afterCR:
            afterCR = false
            return nil
        case UInt8(ascii: "\n"), UInt8(ascii: "\r"):
            afterCR = byte == UInt8(ascii: "\r")
            defer { line.removeAll(keepingCapacity: true) }
            return feed(String(decoding: line, as: UTF8.self))
        default:
            afterCR = false
            line.append(byte)
            return nil
        }
    }

    mutating func feed(_ line: String) -> Message? {
        if line.isEmpty {
            defer { data = []; event = "" }
            guard !data.isEmpty else { return nil }
            return Message(event: event.isEmpty ? "message" : event, data: data.joined(separator: "\n"))
        }
        if line.hasPrefix(":") { return nil }
        let colon = line.firstIndex(of: ":")
        let field = colon.map { line[..<$0] } ?? Substring(line)
        var value = colon.map { line[line.index(after: $0)...] } ?? ""
        if value.hasPrefix(" ") { value = value.dropFirst() }
        switch field {
        case "data": data.append(String(value))
        case "event": event = String(value)
        case "retry":
            if !value.isEmpty, value.allSatisfy({ $0.isASCII && $0.isNumber }), let ms = Int(value) { retry = .milliseconds(ms) }
        default: break
        }
        return nil
    }
}
