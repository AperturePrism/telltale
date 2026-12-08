import SwiftUI
import Combine
import CryptoKit
import ServiceManagement

/// Wraps SMAppService (macOS 13+), the supported way to register a login item.
/// The older `System Events` AppleScript path silently no-ops on modern
/// macOS and cannot be queried, so the app owns this itself.
enum LaunchAtLogin {
    static var isEnabled: Bool {
        SMAppService.mainApp.status == .enabled
    }

    /// Returns the new state, or nil if the change failed.
    @discardableResult
    static func set(_ enabled: Bool) -> Bool? {
        do {
            if enabled {
                if SMAppService.mainApp.status != .enabled {
                    try SMAppService.mainApp.register()
                }
            } else {
                if SMAppService.mainApp.status == .enabled {
                    try SMAppService.mainApp.unregister()
                }
            }
            return SMAppService.mainApp.status == .enabled
        } catch {
            return nil
        }
    }
}

enum ConnectionState: Equatable {
    case unpaired
    case connecting
    case ok(Date)
    case failed(String)

    var label: String {
        switch self {
        case .unpaired: return "未配对"
        case .connecting: return "连接中…"
        case .ok: return "已连接"
        case .failed: return "连接失败"
        }
    }
}

@MainActor
final class AppState: ObservableObject {
    @Published var config: Config?
    @Published var lastSnapshot: Snapshot?
    /// Latest load sample, shown in the popover.
    @Published var lastMetrics: SystemMetrics?
    /// Latest health sample, shown in the popover.
    @Published var lastHealth: SystemHealth?
    /// Top foreground apps since the last flush, for the popover.
    @Published var recentApps: [(name: String, seconds: Double)] = []
    @Published var connection: ConnectionState = .unpaired
    @Published var lastError: String?
    @Published var paused = false

    // pairing form
    @Published var pairServer: String = ""
    @Published var pairCode: String = ""
    @Published var pairName: String = ""
    @Published var pairing = false
    @Published var pairError: String?
    @Published var launchAtLogin = LaunchAtLogin.isEnabled
    /// What the server currently has stored — not what is being edited.
    @Published var manualState: String?
    @Published var manualText: String = ""

    /// The in-progress edit in the popover. Nothing is sent until the user
    /// presses 确定, so picking a chip and typing a note are one action.
    @Published var draftState: String?
    @Published var draftText: String = ""

    /// Result of the last 确定 press, shown next to the button.
    @Published var manualFeedback: ManualFeedback?

    enum ManualFeedback: Equatable {
        case saving
        case saved(String)
        case failed(String)
    }

    var refreshIcon: ((String, String) -> Void)?

    private let store = ConfigStore()
    private var key: Curve25519.Signing.PrivateKey!
    private var client: APIClient?
    private var timer: Task<Void, Never>?
    private var usageTimer: Task<Void, Never>?
    private var wakeObserver: NSObjectProtocol?
    private var sleepObserver: NSObjectProtocol?

    private let usage = UsageTracker()
    private let metrics = MetricsSampler()
    private let health = HealthSampler()
    private let context = ContextSampler()

    func start() {
        key = Keychain.loadOrCreateKey()
        config = store.load()

        if let config {
            pairServer = config.serverURL
            pairName = config.deviceName
            connect(config)
        } else {
            connection = .unpaired
            updateIcon()
        }

        // React immediately to lock/unlock and wake, instead of waiting for a tick.
        wakeObserver = NotificationCenter.default.addObserver(
            forName: NSWorkspace.didWakeNotification, object: nil, queue: .main
        ) { [weak self] _ in
            Task { @MainActor in self?.tick(force: true) }
        }
        sleepObserver = DistributedNotificationCenter.default.addObserver(
            forName: NSNotification.Name("com.apple.screenIsUnlocked"), object: nil, queue: .main
        ) { [weak self] _ in
            Task { @MainActor in self?.tick(force: true) }
        }
        DistributedNotificationCenter.default.addObserver(
            forName: NSNotification.Name("com.apple.screenIsLocked"), object: nil, queue: .main
        ) { [weak self] _ in
            Task { @MainActor in self?.tick(force: true) }
        }
    }

    // ------------------------------------------------------------ pairing

    func pair() async {
        let server = pairServer.trimmingCharacters(in: .whitespacesAndNewlines)
        let code = pairCode.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        guard let base = normalizeServer(server) else {
            pairError = "服务器地址无效"
            return
        }
        guard !code.isEmpty else {
            pairError = "请输入配对码"
            return
        }
        let name = pairName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty else {
            pairError = "请输入设备名"
            return
        }

        pairing = true
        pairError = nil
        defer { pairing = false }

        do {
            let result = try await APIClient.pair(
                baseURL: base,
                code: code,
                name: name,
                icon: "laptop_mac",
                key: key
            )
            let cfg = Config(
                serverURL: base.absoluteString,
                deviceId: result.deviceId,
                deviceName: result.name,
                icon: "laptop_mac",
                heartbeatSeconds: 10
            )
            store.save(cfg)
            config = cfg
            connect(cfg)
        } catch {
            pairError = error.localizedDescription
        }
    }

    private func normalizeServer(_ raw: String) -> URL? {
        var s = raw
        if !s.contains("://") { s = "https://" + s }
        guard var comps = URLComponents(string: s), let host = comps.host, !host.isEmpty else { return nil }
        comps.path = ""
        comps.query = nil
        comps.fragment = nil
        return comps.url
    }

    // ------------------------------------------------------------ lifecycle

    func unpair() {
        timer?.cancel()
        timer = nil
        client = nil
        store.clear()
        config = nil
        lastSnapshot = nil
        connection = .unpaired
        updateIcon()
    }

    func togglePause() {
        paused.toggle()
        if paused {
            Task { await sendState("offline") }
        } else {
            tick(force: true)
        }
        updateIcon()
    }

    func setLaunchAtLogin(_ enabled: Bool) {
        if let result = LaunchAtLogin.set(enabled) {
            launchAtLogin = result
        } else {
            launchAtLogin = LaunchAtLogin.isEnabled
        }
    }

    private func connect(_ cfg: Config) {
        guard let url = URL(string: cfg.serverURL) else {
            connection = .failed("服务器地址无效")
            return
        }
        client = APIClient(baseURL: url, key: key, deviceId: cfg.deviceId)
        client?.onUnauthorized = { [weak self] in
            Task { @MainActor in
                self?.connection = .failed("设备未授权，请重新配对")
                self?.updateIcon()
            }
        }
        // Prime the delta-based samplers so the first heartbeat carries real
        // CPU and network numbers instead of nulls.
        metrics.prime()

        // Pull the server's view before the first push. A restart must not
        // clobber a manual override that is still in effect — otherwise every
        // launch (or update) silently resets "勿扰 · 开会中" back to online.
        Task {
            await restoreServerState()
            startTimer(seconds: cfg.heartbeatSeconds)
            startUsagePolling()
            tick(force: true)
        }
    }

    /// Adopt the stored manual status, if it is still valid.
    ///
    /// The server is the source of truth while an override is unexpired: it
    /// may have been set from another machine, or survive an app update. Local
    /// state is only used when the server has nothing or has expired.
    private func restoreServerState() async {
        guard let client else { return }
        do {
            let (code, data) = try await client.get("/api/status")
            guard code == 200,
                  let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let devices = json["devices"] as? [[String: Any]],
                  let id = config?.deviceId,
                  let mine = devices.first(where: { ($0["id"] as? String) == id })
            else { return }

            await MainActor.run {
                if let manual = mine["manual"] as? String, !manual.isEmpty {
                    // Populate both the live value and the editor draft so the
                    // popover opens showing what is actually in effect.
                    self.manualText = manual
                    self.manualState = (mine["state"] as? String) ?? "online"
                    self.draftState = self.manualState
                    self.draftText = manual
                } else {
                    self.manualState = nil
                    self.manualText = ""
                    self.draftState = nil
                }
            }
        } catch {
            // Offline start: keep local state and let the first tick decide.
        }
    }

    private func startTimer(seconds: Int) {
        timer?.cancel()
        timer = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(max(5, seconds)))
                if Task.isCancelled { break }
                await MainActor.run { self?.tick(force: false) }
            }
        }
    }

    /// Poll the frontmost app every 10s, independently of the heartbeat, so
    /// quick app switches still get counted.
    private func startUsagePolling() {
        usageTimer?.cancel()
        usageTimer = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(10))
                if Task.isCancelled { break }
                await MainActor.run { self?.usage.poll() }
            }
        }
    }

    // ------------------------------------------------------------ reporting

    /// The sampler throttles itself; this only needs to say "enough time has
    /// passed that a sample could exist". A slightly shorter window than the
    /// sampler's keeps ticks from being skipped by scheduler jitter.
    private var metricsDue: Bool {
        Date().timeIntervalSince(metricsLastSampleAt) >= 8
    }

    func tick(force: Bool) {
        guard !paused, client != nil else { return }
        let snapshot = Activity.snapshot()
        lastSnapshot = snapshot

        // Only send when something changed, or on a slower keep-alive cadence.
        let changed = snapshot.state != lastSent?.state
            || snapshot.battery != lastSent?.battery
            || snapshot.appName != lastSent?.appName
            || snapshot.using != lastSent?.using

        // A due metrics sample is itself a reason to send: without this the
        // 90s keep-alive would starve the 10s sampler.
        guard changed || force || metricsDue || secondsSinceSend() >= 90 else { return }

        Task { await send(snapshot) }
    }

    private var lastSent: Snapshot?
    private var lastSentAt: Date = .distantPast
    private var metricsLastSampleAt: Date = .distantPast

    private func secondsSinceSend() -> TimeInterval {
        Date().timeIntervalSince(lastSentAt)
    }

    /// Build the request body: the base snapshot plus whatever optional v2
    /// payloads have accumulated. Usage is drained only after a successful
    /// send, so a failed request does not silently lose the sample.
    private func buildBody(_ snapshot: Snapshot) -> [String: Any] {
        var body = snapshot.json

        // Ask the sampler to refresh (it self-throttles), then attach whatever
        // it has. Content that has not changed is re-sent each time; the
        // server stores only the latest value, so this is idempotent.
        let front = NSWorkspace.shared.frontmostApplication
        context.refresh(bundleId: front?.bundleIdentifier, appName: front?.localizedName)
        // Always send the object, even when empty: the server treats a
        // present-but-null context as "nothing playing", and an absent one as
        // "old client, keep what you have". Omitting it here would make a
        // stopped player keep showing its last track forever.
        body["context"] = context.snapshot()
        if let m = metrics.sample() {
            metricsLastSampleAt = Date()
            if !m.isEmpty {
                body["metrics"] = m.json
                lastMetrics = m
            }
        }

        // Health rides in its own object so a failure to read any one signal
        // leaves the rest of the payload intact.
        if let h = health.sample(), !h.isEmpty {
            body["health"] = h.json
            lastHealth = h
        }
        return body
    }

    private func send(_ snapshot: Snapshot) async {
        guard let client else { return }
        connection = .connecting

        var body = buildBody(snapshot)
        // Attach usage but keep the drained entries so we can restore them if
        // the request fails.
        let usageEntries = usage.drain()
        recentApps = usage.snapshot().prefix(3).map { (name: $0.appName, seconds: $0.seconds) }
        if !usageEntries.isEmpty {
            body["usage"] = usageEntries
            body["clientDay"] = Self.localDayString()
        }

        do {
            let (code, data) = try await client.send("/api/ingest", body: body)
            if code == 200 {
                lastSent = snapshot
                lastSentAt = Date()
                connection = .ok(Date())
                lastError = nil
            } else {
                usage.restore(usageEntries)
                let msg = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])
                    .flatMap { ($0?["error"] as? [String: Any])?["message"] as? String }
                connection = .failed(msg ?? "HTTP \(code)")
                lastError = msg
            }
        } catch {
            connection = .failed(error.localizedDescription)
            lastError = error.localizedDescription
        }
        updateIcon()
    }

    private func sendState(_ state: String) async {
        guard var snapshot = lastSnapshot else { return }
        snapshot.state = state
        snapshot.using = false
        await send(snapshot)
    }

    // ------------------------------------------------------------ manual status

    /// Pin a state for `minutes`, or clear the override with nil.
    /// Load the stored value into the draft, so the editor opens on what is
    /// actually live instead of an empty form.
    func beginEditingManual() {
        draftState = manualState
        draftText = manualText
        manualFeedback = nil
    }

    func cancelEditingManual() {
        beginEditingManual()
    }

    /// Commit the draft. Reports the outcome explicitly — the previous version
    /// updated the UI optimistically and stayed silent on failure, so a
    /// rejected request looked exactly like a successful one.
    func commitManual(minutes: Int = 120) {
        guard let client else {
            manualFeedback = .failed("未连接")
            return
        }

        let targetState = draftState
        let text = draftText.trimmingCharacters(in: .whitespacesAndNewlines)
        manualFeedback = .saving

        Task {
            var body: [String: Any] = ["state": targetState ?? "clear"]
            if !text.isEmpty { body["text"] = text }
            if targetState != nil { body["minutes"] = minutes }

            do {
                let (code, data) = try await client.send("/api/manual", body: body)
                if code == 200 {
                    await MainActor.run {
                        self.manualState = targetState
                        self.manualText = text
                        self.manualFeedback = .saved(targetState == nil ? "已清除" : "已生效")
                    }
                } else {
                    let msg = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])
                        .flatMap { ($0?["error"] as? [String: Any])?["message"] as? String }
                    await MainActor.run {
                        self.manualFeedback = .failed(msg ?? "失败 (\(code))")
                    }
                }
            } catch {
                await MainActor.run {
                    self.manualFeedback = .failed(error.localizedDescription)
                }
            }
            await MainActor.run { self.tick(force: true) }
        }
    }

    /// Clear the live override, without going through the draft.
    func clearManual() {
        draftState = nil
        draftText = ""
        commitManual()
    }

    /// The server keys usage by local calendar day; send the same one it would
    /// compute, so a client in another timezone does not land in the wrong bucket.
    static func localDayString(_ date: Date = Date()) -> String {
        let f = DateFormatter()
        f.calendar = Calendar(identifier: .gregorian)
        f.locale = Locale(identifier: "en_US_POSIX")
        f.dateFormat = "yyyy-MM-dd"
        return f.string(from: date)
    }

    // ------------------------------------------------------------ icon

    private func updateIcon() {
        let symbol: String
        let tip: String

        if paused {
            symbol = "pause.circle"
            tip = "已暂停上报"
        } else {
            switch connection {
            case .unpaired:
                symbol = "circle.dashed"
                tip = "未配对"
            case .connecting:
                symbol = "arrow.triangle.2.circlepath"
                tip = "连接中"
            case .failed:
                symbol = "exclamationmark.triangle"
                tip = lastError ?? "连接失败"
            case .ok:
                switch lastSnapshot?.state {
                case "online": symbol = "circle.fill"; tip = "在线"
                case "away": symbol = "circle.lefthalf.filled"; tip = "暂离"
                default: symbol = "moon"; tip = "离线"
                }
            }
        }

        refreshIcon?(symbol, tip)
    }
}
