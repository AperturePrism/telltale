import Foundation
import AppKit
import IOKit.ps
import CoreGraphics

/// One observation of what the Mac is doing right now.
struct Snapshot {
    var state: String        // online | away | offline
    var battery: Int?
    var charging: Bool?
    var using: Bool
    var appName: String?

    var json: [String: Any] {
        var d: [String: Any] = [
            "state": state,
            "using": using,
        ]
        if let battery {
            d["battery"] = ["level": battery, "charging": charging ?? false]
        }
        if let appName {
            d["appName"] = appName
        }
        return d
    }
}

enum Activity {
    /// Seconds since the last HID event (keyboard, mouse, trackpad).
    static func idleSeconds() -> TimeInterval {
        CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: .init(rawValue: ~0)!)
    }

    static func screenLocked() -> Bool {
        guard let dict = CGSessionCopyCurrentDictionary() as? [String: Any] else { return false }
        if (dict["CGSSessionScreenIsLocked"] as? Bool) == true { return true }
        // No console session means the fast-user-switch shield is up.
        if (dict["kCGSSessionOnConsoleKey"] as? Bool) == false { return true }
        return false
    }

    static func displayAsleep() -> Bool {
        CGDisplayIsAsleep(CGMainDisplayID()) != 0
    }

    /// Frontmost application's display name, or nil when nothing is focused.
    static func frontApp() -> String? {
        guard let app = NSWorkspace.shared.frontmostApplication else { return nil }
        if app.bundleIdentifier == "com.apple.loginwindow" { return nil }
        return app.localizedName
    }

    static func battery() -> (level: Int, charging: Bool)? {
        guard let blob = IOPSCopyPowerSourcesInfo()?.takeRetainedValue(),
              let list = IOPSCopyPowerSourcesList(blob)?.takeRetainedValue() as? [CFTypeRef]
        else { return nil }

        for source in list {
            guard let info = IOPSGetPowerSourceDescription(blob, source)?
                .takeUnretainedValue() as? [String: Any]
            else { continue }
            guard (info[kIOPSTypeKey] as? String) == kIOPSInternalBatteryType else { continue }

            let current = info[kIOPSCurrentCapacityKey] as? Int ?? 0
            let capacity = info[kIOPSMaxCapacityKey] as? Int ?? 100
            guard capacity > 0 else { continue }

            let level = Int((Double(current) / Double(capacity) * 100).rounded())
            let charging = (info[kIOPSIsChargingKey] as? Bool) ?? false
            return (min(100, max(0, level)), charging)
        }
        return nil
    }

    /// Decide the state from raw signals.
    ///
    /// online : screen on, unlocked, input within `awayAfter`
    /// away   : screen on and unlocked, but idle longer than `awayAfter`
    /// offline: screen locked or asleep (the server also times devices out)
    static func snapshot(awayAfter: TimeInterval = 120) -> Snapshot {
        let batteryInfo = battery()
        let locked = screenLocked()
        let asleep = displayAsleep()

        if locked || asleep {
            return Snapshot(
                state: "offline",
                battery: batteryInfo?.level,
                charging: batteryInfo?.charging,
                using: false,
                appName: nil
            )
        }

        let idle = idleSeconds()
        let using = idle < awayAfter
        return Snapshot(
            state: using ? "online" : "away",
            battery: batteryInfo?.level,
            charging: batteryInfo?.charging,
            using: using,
            appName: frontApp()
        )
    }
}
