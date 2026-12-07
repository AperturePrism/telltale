import Foundation
import CryptoKit

/// Everything the app persists: server URL, device identity, signing key.
///
/// The private key lives in the macOS Keychain, never in a plist. Everything
/// else is small config and goes to UserDefaults.
struct Config: Codable {
    var serverURL: String
    var deviceId: String
    var deviceName: String
    var icon: String
    var heartbeatSeconds: Int

    static let icon = "laptop_mac"

    /// The heartbeat is a product decision, not user config, so an old saved
    /// value must not permanently pin an upgraded app to its previous cadence.
    /// Anything faster than this is rewritten on load.
    ///
    /// This was 10s, which read as "live" but cost roughly 9 D1 queries per
    /// tick — enough to exhaust the free tier's 5M row reads in about a day.
    /// 30s still feels current for a status page and cuts that by two thirds.
    static let defaultHeartbeatSeconds = 30

    /// Never assume a display name. The machine's host name is often a real
    /// person's name, and this value is shown on a public status page, so the
    /// field starts empty and the user types what they want.
    static let defaultName = ""
}

final class ConfigStore {
    private static let key = "devmon.config"
    private let defaults = UserDefaults.standard

    /// Defaults suites of earlier bundle identifiers.
    ///
    /// UserDefaults is scoped per bundle id, so renaming the app orphans the
    /// old config. Anything listed here is adopted on first launch instead of
    /// asking the user to pair again. Empty for a fresh install; add a previous
    /// id when renaming a released build.
    private static let legacyDomains: [String] = []

    func load() -> Config? {
        if let data = defaults.data(forKey: Self.key),
           let cfg = try? JSONDecoder().decode(Config.self, from: data) {
            return migrate(cfg)
        }
        for domain in Self.legacyDomains {
            guard let old = UserDefaults(suiteName: domain),
                  let data = old.data(forKey: Self.key),
                  let cfg = try? JSONDecoder().decode(Config.self, from: data)
            else { continue }
            let upgraded = migrate(cfg)
            save(upgraded)
            old.removeObject(forKey: Self.key)
            return upgraded
        }
        return nil
    }

    /// Bring a stored config in line with current defaults.
    private func migrate(_ cfg: Config) -> Config {
        guard cfg.heartbeatSeconds < Config.defaultHeartbeatSeconds else { return cfg }
        var upgraded = cfg
        upgraded.heartbeatSeconds = Config.defaultHeartbeatSeconds
        save(upgraded)
        return upgraded
    }

    func save(_ config: Config) {
        guard let data = try? JSONEncoder().encode(config) else { return }
        defaults.set(data, forKey: Self.key)
    }

    func clear() {
        defaults.removeObject(forKey: Self.key)
        Keychain.delete()
    }
}

/// Ed25519 identity stored as a file, not in the Keychain.
///
/// Keychain items carry an ACL naming the exact program that created them.
/// This app is signed ad-hoc / self-signed, so every rebuild produces a
/// different code signature and macOS treats it as a new program — which means
/// a password prompt on every launch, and a prompt that can strand the app
/// behind a modal dialog.
///
/// The key lives in `~/Library/Application Support/dev.telltale.mac/` with
/// 0600 permissions instead. It is a device signing key for a public status
/// page, not a password: anyone who can read this file can already run code as
/// this user, so the Keychain added ceremony without adding real protection.
enum Keychain {
    /// Previous Keychain service names, migrated to the file store on launch.
    private static let legacyServices: [String] = []
    private static let legacyAccount = "device-signing-key"

    private static var keyFileURL: URL {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        return base
            .appendingPathComponent("dev.telltale.mac", isDirectory: true)
            .appendingPathComponent("device-key")
    }

    static func loadOrCreateKey() -> Curve25519.Signing.PrivateKey {
        if let existing = loadKey() { return existing }
        let key = Curve25519.Signing.PrivateKey()
        store(key)
        return key
    }

    static func loadKey() -> Curve25519.Signing.PrivateKey? {
        if let data = try? Data(contentsOf: keyFileURL),
           let key = try? Curve25519.Signing.PrivateKey(rawRepresentation: data) {
            return key
        }
        // One-time migration from a previous Keychain-backed install.
        if let legacy = migrateFromKeychain() {
            store(legacy)
            for service in legacyServices {
                SecItemDelete([
                    kSecClass as String: kSecClassGenericPassword,
                    kSecAttrService as String: service,
                    kSecAttrAccount as String: legacyAccount,
                ] as CFDictionary)
            }
            return legacy
        }
        return nil
    }

    private static func migrateFromKeychain() -> Curve25519.Signing.PrivateKey? {
        for service in legacyServices {
            let q: [String: Any] = [
                kSecClass as String: kSecClassGenericPassword,
                kSecAttrService as String: service,
                kSecAttrAccount as String: legacyAccount,
                kSecReturnData as String: true,
                kSecMatchLimit as String: kSecMatchLimitOne,
            ]
            var item: CFTypeRef?
            guard SecItemCopyMatching(q as CFDictionary, &item) == errSecSuccess,
                  let data = item as? Data,
                  let key = try? Curve25519.Signing.PrivateKey(rawRepresentation: data)
            else { continue }
            return key
        }
        return nil
    }

    static func store(_ key: Curve25519.Signing.PrivateKey) {
        let url = keyFileURL
        let dir = url.deletingLastPathComponent()
        try? FileManager.default.createDirectory(
            at: dir,
            withIntermediateDirectories: true,
            attributes: [.posixPermissions: 0o700]
        )
        let data = key.rawRepresentation
        do {
            try data.write(to: url, options: [.atomic, .completeFileProtection])
            try FileManager.default.setAttributes(
                [.posixPermissions: 0o600],
                ofItemAtPath: url.path
            )
        } catch {
            FileHandle.standardError.write(
                Data("failed to persist device key: \(error.localizedDescription)\n".utf8)
            )
        }
    }

    static func delete() {
        try? FileManager.default.removeItem(at: keyFileURL)
    }
}

extension Data {
    /// base64url without padding, matching the server's decoder.
    var base64url: String {
        base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }
}
