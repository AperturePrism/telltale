import Foundation
import AppKit

/// Accumulates foreground-app time locally and flushes deltas to the server.
///
/// Sampling every few seconds and posting every sample would be wasteful and
/// would leak a very fine-grained activity log. Instead we poll the frontmost
/// app, attribute the elapsed interval to it, and send a compact per-app
/// summary at the normal heartbeat cadence.
final class UsageTracker {
    struct Entry {
        var appName: String
        var bundleId: String?
        var seconds: Double
    }

    private var pending: [String: Entry] = [:]
    private var lastPoll: Date = Date()
    private var lastApp: (name: String, bundleId: String?)?

    /// Poll the frontmost app and credit the time since the previous poll.
    /// Call this on a short timer (e.g. every 10 s) independent of the
    /// heartbeat, so short app switches are not lost.
    func poll(now: Date = Date()) {
        let elapsed = now.timeIntervalSince(lastPoll)
        lastPoll = now

        // Only attribute a sensible interval; a sleep/wake gap would otherwise
        // dump minutes of bogus time onto whatever is frontmost afterwards.
        guard elapsed > 0, elapsed < 120 else {
            lastApp = currentApp()
            return
        }

        if let app = currentApp() {
            var e = pending[app.name] ?? Entry(appName: app.name, bundleId: app.bundleId, seconds: 0)
            e.seconds += elapsed
            if e.bundleId == nil { e.bundleId = app.bundleId }
            pending[app.name] = e
        }
        lastApp = currentApp()
    }

    private func currentApp() -> (name: String, bundleId: String?)? {
        guard let app = NSWorkspace.shared.frontmostApplication else { return nil }
        let name = app.localizedName ?? "Unknown"
        // Ignore the login window and our own process.
        if app.bundleIdentifier == "com.apple.loginwindow" { return nil }
        if app.bundleIdentifier == Bundle.main.bundleIdentifier { return nil }
        return (name, app.bundleIdentifier)
    }

    /// Take everything accumulated since the last flush.
    func drain() -> [[String: Any]] {
        guard !pending.isEmpty else { return [] }
        let entries = pending.values
            .filter { $0.seconds >= 1 } // drop sub-second blips
            .sorted { $0.seconds > $1.seconds }
        pending.removeAll()

        return entries.map { e in
            var d: [String: Any] = [
                "appName": e.appName,
                "seconds": Int(e.seconds.rounded()),
            ]
            if let b = e.bundleId { d["bundleId"] = b }
            return d
        }
    }

    /// Put drained entries back after a failed send, so no time is lost.
    func restore(_ entries: [[String: Any]]) {
        for e in entries {
            guard let name = e["appName"] as? String,
                  let secs = e["seconds"] as? Int
            else { continue }
            var existing = pending[name] ?? Entry(
                appName: name,
                bundleId: e["bundleId"] as? String,
                seconds: 0
            )
            existing.seconds += Double(secs)
            pending[name] = existing
        }
    }

    /// Peek without clearing, for the menu bar popover.
    func snapshot() -> [Entry] {
        pending.values.sorted { $0.seconds > $1.seconds }
    }

    func reset() {
        pending.removeAll()
        lastPoll = Date()
    }
}
