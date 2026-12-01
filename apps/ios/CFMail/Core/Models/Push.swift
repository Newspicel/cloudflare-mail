import Foundation

/// `GET /api/push/config` (`PushConfigDto`): the bundle id the server pushes
/// to over APNs, nil when it has no APNs key.
nonisolated struct PushConfig: Codable, Sendable, Hashable {
    var apnsTopic: String?
}

/// `PUT /api/push/devices` (`PushDeviceDto`): whether the server will push to
/// this device.
nonisolated struct PushDevice: Codable, Sendable, Hashable {
    var active: Bool
}
