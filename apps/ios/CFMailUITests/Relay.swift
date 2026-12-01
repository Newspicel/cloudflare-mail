import Foundation
import Network

/// A TCP relay between the app and the server that a test can cut, to drop
/// the event stream the way a network change or a suspended radio does.
nonisolated final class Relay: @unchecked Sendable {
    private let listener: NWListener
    private let upstream: NWEndpoint
    private let queue = DispatchQueue(label: "relay")
    private var open: [NWConnection] = []
    private var refusing = false

    init(to server: URL) throws {
        guard let host = server.host(), let port = server.port.flatMap({ NWEndpoint.Port(rawValue: UInt16($0)) })
        else { throw NSError(domain: "Relay", code: 0, userInfo: [NSLocalizedDescriptionKey: "server needs a port"]) }
        upstream = .hostPort(host: .init(host), port: port)
        listener = try NWListener(using: .tcp, on: .any)
        let ready = DispatchSemaphore(value: 0)
        listener.stateUpdateHandler = { if case .ready = $0 { ready.signal() } }
        listener.newConnectionHandler = { [unowned self] in accept($0) }
        listener.start(queue: queue)
        _ = ready.wait(timeout: .now() + 5)
    }

    var url: String { "http://127.0.0.1:\(listener.port?.rawValue ?? 0)" }

    /// Drops every open connection and refuses new ones for a while.
    func cut(for seconds: TimeInterval) {
        queue.sync {
            refusing = true
            open.forEach { $0.cancel() }
            open = []
        }
        queue.asyncAfter(deadline: .now() + seconds) { self.refusing = false }
    }

    func stop() {
        queue.sync {
            listener.cancel()
            open.forEach { $0.cancel() }
            open = []
        }
    }

    private func accept(_ inbound: NWConnection) {
        guard !refusing else { return inbound.cancel() }
        let outbound = NWConnection(to: upstream, using: .tcp)
        open += [inbound, outbound]
        inbound.start(queue: queue)
        outbound.start(queue: queue)
        pump(inbound, to: outbound)
        pump(outbound, to: inbound)
    }

    private func pump(_ from: NWConnection, to: NWConnection) {
        from.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, done, error in
            if let data, !data.isEmpty {
                to.send(content: data, completion: .contentProcessed { _ in })
            }
            guard !done, error == nil else {
                from.cancel()
                to.cancel()
                return
            }
            self?.pump(from, to: to)
        }
    }
}
