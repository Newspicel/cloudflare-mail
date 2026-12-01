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

    func signals() -> AsyncStream<StreamSignal> {
        AsyncStream(bufferingPolicy: .bufferingNewest(64)) { continuation in
            let task = Task {
                var backoff: Duration = .seconds(1)
                while !Task.isCancelled {
                    do {
                        let (bytes, _) = try await client.eventBytes()
                        backoff = .seconds(1)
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
                        // `lines` never yields the blank line that ends an SSE
                        // event, so dispatch on the `data:` line itself: the hub
                        // writes each event as one line of JSON. `: connected`
                        // comments and `event:` lines (the JSON's own `type`)
                        // fall through.
                        for try await line in bytes.lines {
                            if Task.isCancelled { break }
                            heard.withLock { $0 = .now }
                            guard line.hasPrefix("data:"),
                                  let data = line.dropFirst(5).trimmingCharacters(in: .whitespaces).data(using: .utf8),
                                  let event = HubEvent.parse(data)
                            else { continue }
                            continuation.yield(.event(event))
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
