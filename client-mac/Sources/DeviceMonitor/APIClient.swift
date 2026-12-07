import Foundation
import CryptoKit

/// Signed HTTP client for the devmon server.
///
/// Every request carries an Ed25519 signature over
///   METHOD \n PATH?QUERY \n TIMESTAMP_MS \n SHA256_HEX(body)
/// so the server can authenticate the device without a shared secret.
final class APIClient {
    let baseURL: URL
    private let key: Curve25519.Signing.PrivateKey
    private var deviceId: String

    var onUnauthorized: (() -> Void)?

    init(baseURL: URL, key: Curve25519.Signing.PrivateKey, deviceId: String) {
        self.baseURL = baseURL
        self.key = key
        self.deviceId = deviceId
    }

    func updateDeviceId(_ id: String) {
        deviceId = id
    }

    // ------------------------------------------------------------ signed

    @discardableResult
    func send(_ path: String, body: [String: Any]) async throws -> (Int, Data) {
        guard let url = URL(string: path, relativeTo: baseURL) else {
            throw APIError.badURL
        }
        let payload = try JSONSerialization.data(withJSONObject: body, options: [.sortedKeys])
        let ts = Int(Date().timeIntervalSince1970 * 1000)

        let digest = SHA256.hash(data: payload)
        let bodyHash = digest.map { String(format: "%02x", $0) }.joined()
        let canonical = [
            "POST",
            url.path,
            String(ts),
            bodyHash,
        ].joined(separator: "\n")

        let signature = try key.signature(for: Data(canonical.utf8))
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue(deviceId, forHTTPHeaderField: "X-Device-Id")
        req.setValue(String(ts), forHTTPHeaderField: "X-Timestamp")
        req.setValue(signature.base64url, forHTTPHeaderField: "X-Signature")
        req.httpBody = payload
        req.timeoutInterval = 15

        let (data, resp) = try await URLSession.shared.data(for: req)
        let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
        if code == 401 { onUnauthorized?() }
        return (code, data)
    }

    /// Plain authenticated-by-cookie-free GET for public endpoints.
    ///
    /// `/api/status` needs no signature, so this does not build a canonical
    /// string — it exists so startup can read the server's view of this device.
    func get(_ path: String) async throws -> (Int, Data) {
        guard let url = URL(string: path, relativeTo: baseURL) else {
            throw APIError.badURL
        }
        var req = URLRequest(url: url)
        req.httpMethod = "GET"
        req.timeoutInterval = 10
        let (data, resp) = try await URLSession.shared.data(for: req)
        return ((resp as? HTTPURLResponse)?.statusCode ?? 0, data)
    }

    // ------------------------------------------------------------ pairing

    struct PairResult {
        let deviceId: String
        let name: String
    }

    static func pair(
        baseURL: URL,
        code: String,
        name: String,
        icon: String,
        key: Curve25519.Signing.PrivateKey
    ) async throws -> PairResult {
        var req = URLRequest(url: URL(string: "/api/pair", relativeTo: baseURL)!)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.timeoutInterval = 20
        req.httpBody = try JSONSerialization.data(withJSONObject: [
            "code": code,
            "name": name,
            "icon": icon,
            "publicKey": key.publicKey.rawRepresentation.base64url,
            "suggestedId": slug(name),
        ])

        let (data, resp) = try await URLSession.shared.data(for: req)
        let status = (resp as? HTTPURLResponse)?.statusCode ?? 0
        guard status == 200 else {
            let msg = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])
                .flatMap { ($0?["error"] as? [String: Any])?["message"] as? String }
            throw APIError.server(status, msg ?? "配对失败 (\(status))")
        }
        let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any]
        guard let id = obj?["deviceId"] as? String, let nm = obj?["name"] as? String else {
            throw APIError.decode
        }
        return PairResult(deviceId: id, name: nm)
    }

    /// Lowercase ascii slug for a default device id; the server validates it.
    static func slug(_ name: String) -> String {
        let ascii = name.lowercased().unicodeScalars.filter {
            ($0.value >= 97 && $0.value <= 122) || ($0.value >= 48 && $0.value <= 57)
        }
        var s = String(String.UnicodeScalarView(ascii))
        if s.isEmpty { s = "mac" }
        return String(s.prefix(24))
    }
}

enum APIError: LocalizedError {
    case badURL
    case decode
    case server(Int, String)

    var errorDescription: String? {
        switch self {
        case .badURL: return "服务器地址无效"
        case .decode: return "服务器返回了无法解析的数据"
        case let .server(code, msg): return "\(msg) (\(code))"
        }
    }
}
