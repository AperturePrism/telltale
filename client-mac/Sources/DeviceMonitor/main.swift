import AppKit
import SwiftUI
import CryptoKit

// Top-level entry point (this file must stay named main.swift).

// ---------------------------------------------------------------- CLI modes
//
// A menu-bar app is hard to assert against, so the same code paths are
// reachable from the terminal:
//
//   DeviceMonitor --probe              what the app would report right now
//   DeviceMonitor --pair URL CODE NAME pair this Mac, then exit
//   DeviceMonitor --once               send one heartbeat, print the result
//   DeviceMonitor --status             show what is stored locally

let args = CommandLine.arguments

func cliPair() async {
    guard args.count >= 5 else {
        FileHandle.standardError.write(Data("usage: --pair <server> <code> <name>\n".utf8))
        exit(2)
    }
    var raw = args[2]
    if !raw.contains("://") { raw = "https://" + raw }
    guard let url = URL(string: raw), url.host != nil else {
        FileHandle.standardError.write(Data("invalid server url\n".utf8))
        exit(2)
    }

    let key = Keychain.loadOrCreateKey()
    do {
        let result = try await APIClient.pair(
            baseURL: url,
            code: args[3],
            name: args[4],
            icon: "laptop_mac",
            key: key
        )
        let cfg = Config(
            serverURL: url.absoluteString,
            deviceId: result.deviceId,
            deviceName: result.name,
            icon: "laptop_mac",
            heartbeatSeconds: 10
        )
        ConfigStore().save(cfg)
        print("paired: deviceId=\(result.deviceId) name=\(result.name)")
    } catch {
        FileHandle.standardError.write(Data("\(error.localizedDescription)\n".utf8))
        exit(1)
    }
}

func cliOnce() async {
    guard let cfg = ConfigStore().load(), let url = URL(string: cfg.serverURL) else {
        FileHandle.standardError.write(Data("not paired\n".utf8))
        exit(2)
    }
    let key = Keychain.loadOrCreateKey()
    let client = APIClient(baseURL: url, key: key, deviceId: cfg.deviceId)
    var snap = Activity.snapshot()
    // Optional override, e.g. `--once offline`, so the reported state can be
    // driven from a test without actually locking the screen.
    if let i = args.firstIndex(of: "--once"), i + 1 < args.count,
       ["online", "away", "offline"].contains(args[i + 1]) {
        snap.state = args[i + 1]
        snap.using = args[i + 1] == "online"
    }
    do {
        let (code, data) = try await client.send("/api/ingest", body: snap.json)
        print("HTTP \(code) \(String(data: data, encoding: .utf8) ?? "")")
        fflush(stdout)
        exit(code == 200 ? 0 : 1)
    } catch {
        FileHandle.standardError.write(Data("\(error.localizedDescription)\n".utf8))
        exit(1)
    }
}

func cliStatus() {
    if let cfg = ConfigStore().load() {
        print("server:   \(cfg.serverURL)")
        print("deviceId: \(cfg.deviceId)")
        print("name:     \(cfg.deviceName)")
        print("heartbeat:\(cfg.heartbeatSeconds)s")
    } else {
        print("not paired")
    }
}

if args.contains("--probe") {
    let snap = Activity.snapshot()
    // Two samples are needed for the delta-based counters (disk throughput).
    _ = MetricsSampler().sample(minInterval: 0)
    _ = HealthSampler().sample(minInterval: 0)
    let healthSampler = HealthSampler()
    healthSampler.sample(minInterval: 0)
    Thread.sleep(forTimeInterval: 1.2)
    let health = healthSampler.sample(minInterval: 0)

    let obj: [String: Any] = [
        "snapshot": snap.json,
        "idleSeconds": Activity.idleSeconds(),
        "locked": Activity.screenLocked(),
        "displayAsleep": Activity.displayAsleep(),
        "health": health?.json ?? [:],
    ]
    let data = try! JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys, .prettyPrinted])
    print(String(data: data, encoding: .utf8)!)
    exit(0)
}

if args.contains("--extract") {
    // Debug: exercise the extractors for a given bundle id.
    let bid = args.count > 2 ? args[2] : "com.apple.Terminal"
    print("bundle:", bid)
    print("site:    ", Context.browserHost(bundleId: bid) ?? "nil")
    print("terminal:", Context.terminalCommand(bundleId: bid) ?? "nil")
    if let t = Context.nowPlaying() {
        print("media:   ", t.artist ?? "?", "-", t.title, t.playing ? "(playing)" : "(paused)", "via=\(t.app ?? "?")")
    } else {
        print("media:    nil")
    }
    exit(0)
}

if args.contains("--manual") {
    // Debug helper: exercise /api/manual the same way the popover does.
    //   --manual <online|away|offline|clear> [text] [minutes]
    guard let cfg = ConfigStore().load(), let url = URL(string: cfg.serverURL) else {
        FileHandle.standardError.write(Data("not paired\n".utf8)); exit(2)
    }
    let state = args.count > 2 ? args[2] : "away"
    let text = args.count > 3 ? args[3] : ""
    let minutes = args.count > 4 ? Int(args[4]) ?? 120 : 120

    let key = Keychain.loadOrCreateKey()
    let client = APIClient(baseURL: url, key: key, deviceId: cfg.deviceId)
    let done = DispatchSemaphore(value: 0)

    Task.detached {
        var body: [String: Any] = ["state": state]
        if !text.isEmpty { body["text"] = text }
        if state != "clear" { body["minutes"] = minutes }
        do {
            let (code, data) = try await client.send("/api/manual", body: body)
            print("HTTP \(code) \(String(data: data, encoding: .utf8) ?? "")")
            fflush(stdout)
            done.signal()
            exit(code == 200 ? 0 : 1)
        } catch {
            FileHandle.standardError.write(Data("\(error.localizedDescription)\n".utf8))
            done.signal()
            exit(1)
        }
    }

    while done.wait(timeout: .now() + 0.05) == .timedOut {
        RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.05))
    }
    exit(0)
}

if args.contains("--context") {
    // Debug: show exactly what the extractors produce right now.
    let app = NSWorkspace.shared.frontmostApplication
    var out: [String: Any] = ["app": app?.localizedName ?? "?", "bundle": app?.bundleIdentifier ?? "?"]
    if let t = Context.nowPlaying() { out["media"] = ["title": t.title, "artist": t.artist ?? "", "playing": t.playing] }
    if let b = app?.bundleIdentifier {
        if let h = Context.browserHost(bundleId: b) { out["site"] = h }
        if let c = Context.terminalCommand(bundleId: b) { out["terminal"] = c }
    }
    let d = try! JSONSerialization.data(withJSONObject: out, options: [.prettyPrinted, .sortedKeys])
    print(String(data: d, encoding: .utf8)!)
    exit(0)
}

if args.contains("--status") {
    cliStatus()
    exit(0)
}

if args.contains("--pair") || args.contains("--once") {
    // Drive a real run loop instead of parking the main thread on a
    // semaphore: URLSession's completion handlers need one to fire, and a
    // blocked main thread starves them.
    let done = DispatchSemaphore(value: 0)
    Task.detached {
        if CommandLine.arguments.contains("--pair") {
            await cliPair()
        } else {
            await cliOnce()
        }
        done.signal()
    }
    while done.wait(timeout: .now() + 0.05) == .timedOut {
        RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.05))
    }
    fflush(stdout)
    exit(0)
}

// ---------------------------------------------------------------- app

let app = NSApplication.shared

let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()

final class AppDelegate: NSObject, NSApplicationDelegate {
    private var statusItem: NSStatusItem!
    private var popover: NSPopover!
    private var state: AppState!

    func applicationDidFinishLaunching(_ notification: Notification) {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        statusItem.button?.image = NSImage(systemSymbolName: "circle.dashed", accessibilityDescription: "设备状态")
        statusItem.button?.image?.isTemplate = true
        statusItem.button?.action = #selector(togglePopover)
        statusItem.button?.target = self

        state = AppState()
        state.refreshIcon = { [weak self] symbol, tooltip in
            guard let button = self?.statusItem.button else { return }
            button.image = NSImage(systemSymbolName: symbol, accessibilityDescription: tooltip)
            button.image?.isTemplate = true
            button.toolTip = tooltip
        }
        state.start()

        popover = NSPopover()
        popover.behavior = .transient
        popover.animates = false
        popover.contentViewController = NSHostingController(rootView: PopoverView(state: state))
    }

    @objc private func togglePopover() {
        guard let button = statusItem.button else { return }
        if popover.isShown {
            popover.performClose(nil)
        } else {
            popover.show(relativeTo: button.bounds, of: button, preferredEdge: .minY)
            popover.contentViewController?.view.window?.makeKey()
        }
    }
}
