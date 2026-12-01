import Foundation

extension APIClient {
    func pushConfig() async throws -> PushConfig {
        try await get("api/push/config")
    }

    func registerPushDevice(token: String, environment: String, bundleId: String) async throws -> PushDevice {
        struct Body: Encodable { var token: String; var environment: String; var bundleId: String }
        return try await put("api/push/devices", body: Body(token: token, environment: environment, bundleId: bundleId))
    }

    /// Needs no session (holding the token is the proof), and sends none:
    /// it runs after the jar was cleared, and must not snapshot it.
    func forgetPushDevice(token: String) async throws {
        try await send(parting("DELETE", "api/push/devices/\(token)", cookies: []))
    }
}
