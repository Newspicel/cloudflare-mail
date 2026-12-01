import Foundation
import OSLog
import Security

/// Minimal generic-password wrapper. The session cookie is a bearer credential
/// in all but name, so it lives here rather than in UserDefaults.
///
/// Items written with `accessGroup: .shared` are readable by the AutoFill
/// extension too — that's how a verification code reaches the QuickType bar
/// without a shared container.
nonisolated enum Keychain {
    private static let service = "dev.newspicel.cfmail"
    private static let log = Logger(subsystem: "dev.newspicel.cfmail", category: "keychain")

    /// The `<team>.dev.newspicel.cfmail.shared` group both targets declare.
    /// `kSecAttrAccessGroup` must match an entitled group exactly, and the team
    /// prefix only exists once the bundle is signed, so it's read back from a
    /// probe item: the system files an item without a group into the first
    /// `keychain-access-groups` entry, which is this one. Nil (the default
    /// group, app-only) when the build carries no such entitlement.
    static let sharedAccessGroup: String? = {
        var query = baseQuery("cfmail.access-group-probe", accessGroup: nil)
        query[kSecReturnAttributes as String] = true
        var out: CFTypeRef?
        var status = SecItemCopyMatching(query as CFDictionary, &out)
        if status == errSecItemNotFound {
            query[kSecValueData as String] = Data()
            query[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            status = SecItemAdd(query as CFDictionary, &out)
        }
        guard status == errSecSuccess,
              let group = (out as? [String: Any])?[kSecAttrAccessGroup as String] as? String,
              group.hasSuffix(".dev.newspicel.cfmail.shared")
        else {
            log.error("no shared access group (status \(status, privacy: .public))")
            return nil
        }
        return group
    }()

    static func set(_ data: Data, for key: String, accessGroup: String? = nil) {
        var query = baseQuery(key, accessGroup: accessGroup)
        SecItemDelete(query as CFDictionary)
        query[kSecValueData as String] = data
        // After-first-unlock is the ceiling here: the background refresh reads
        // the session cookie and writes verification codes while the phone is
        // locked. `ThisDeviceOnly` keeps both out of iCloud Keychain and out of
        // a backup restored onto someone else's device.
        query[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let status = SecItemAdd(query as CFDictionary, nil)
        if status != errSecSuccess {
            log.error("could not store \(key, privacy: .public): \(status, privacy: .public)")
        }
    }

    static func get(_ key: String, accessGroup: String? = nil) -> Data? {
        var query = baseQuery(key, accessGroup: accessGroup)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var out: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &out) == errSecSuccess else { return nil }
        return out as? Data
    }

    /// Before the first unlock nothing can be read, which isn't the same as
    /// nothing being there.
    static func isLocked(_ key: String, accessGroup: String? = nil) -> Bool {
        SecItemCopyMatching(baseQuery(key, accessGroup: accessGroup) as CFDictionary, nil) == errSecInteractionNotAllowed
    }

    static func remove(_ key: String, accessGroup: String? = nil) {
        SecItemDelete(baseQuery(key, accessGroup: accessGroup) as CFDictionary)
    }

    private static func baseQuery(_ key: String, accessGroup: String?) -> [String: Any] {
        var query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: key,
        ]
        if let accessGroup { query[kSecAttrAccessGroup as String] = accessGroup }
        return query
    }
}
