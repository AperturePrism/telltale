import Foundation
import AppKit
import IOKit
import CoreWLAN

/// Health signals that are cheap to read, public API, and stable across
/// machines — the things that answer "is this Mac struggling" rather than
/// "how busy is it right now".
///
/// Deliberately excluded: fan speed, CPU temperature, per-core usage. All
/// three need SMC access, which is private, reads nothing on many Apple
/// Silicon configurations, and differs between models. A field that is
/// usually null is worse than a field that does not exist.
struct SystemHealth {
    /// 1, 5 and 15 minute run-queue averages.
    var load1: Double?
    var load5: Double?
    var load15: Double?

    /// Memory pressure: normal | warning | critical.
    ///
    /// More meaningful than the used-percentage: macOS deliberately fills RAM
    /// with cache, so a "95% used" Mac is often perfectly healthy, while a
    /// small machine under real pressure is not.
    var memPressure: String?

    var swapUsedBytes: Int64?
    var swapTotalBytes: Int64?

    /// thermalState: nominal | fair | serious | critical.
    var thermal: String?

    /// Low power mode suppresses background work; it explains a slow machine.
    var lowPower: Bool?

    /// Disk throughput, from the block-storage driver counters.
    var diskReadBps: Int?
    var diskWriteBps: Int?

    /// Wi-Fi signal in dBm (negative; -50 is strong, -80 is weak).
    /// Reading RSSI needs no Location permission — only the SSID does, which
    /// is why the SSID is not collected.
    var wifiRssi: Int?

    var isEmpty: Bool {
        load1 == nil && memPressure == nil && swapUsedBytes == nil
    }

    var json: [String: Any] {
        var d: [String: Any] = [:]
        if let load1 { d["load1"] = (load1 * 100).rounded() / 100 }
        if let load5 { d["load5"] = (load5 * 100).rounded() / 100 }
        if let load15 { d["load15"] = (load15 * 100).rounded() / 100 }
        if let memPressure { d["memPressure"] = memPressure }
        if let swapUsedBytes { d["swapUsed"] = swapUsedBytes }
        if let swapTotalBytes { d["swapTotal"] = swapTotalBytes }
        if let thermal { d["thermal"] = thermal }
        if let lowPower { d["lowPower"] = lowPower }
        if let diskReadBps { d["diskReadBps"] = diskReadBps }
        if let diskWriteBps { d["diskWriteBps"] = diskWriteBps }
        if let wifiRssi { d["wifiRssi"] = wifiRssi }
        return d
    }
}

/// Samples `SystemHealth`, keeping the previous disk counters so throughput can
/// be computed as a delta.
final class HealthSampler {
    private var prevDisk: (read: UInt64, write: UInt64, at: Date)?
    private var lastSampleAt: Date = .distantPast

    func sample(minInterval: TimeInterval = 9) -> SystemHealth? {
        let now = Date()
        guard now.timeIntervalSince(lastSampleAt) >= minInterval else { return nil }
        lastSampleAt = now

        var h = SystemHealth()

        // Load average.
        var loads = [Double](repeating: 0, count: 3)
        if getloadavg(&loads, 3) == 3 {
            h.load1 = loads[0]
            h.load5 = loads[1]
            h.load15 = loads[2]
        }

        h.memPressure = Self.memoryPressure()
        if let swap = Self.swapUsage() {
            h.swapUsedBytes = swap.used
            h.swapTotalBytes = swap.total
        }
        h.thermal = Self.thermalState()
        h.lowPower = ProcessInfo.processInfo.isLowPowerModeEnabled

        if let disk = Self.diskCounters() {
            defer { prevDisk = (disk.read, disk.write, now) }
            if let prev = prevDisk {
                let elapsed = max(1, now.timeIntervalSince(prev.at))
                let dRead = disk.read >= prev.read ? disk.read - prev.read : 0
                let dWrite = disk.write >= prev.write ? disk.write - prev.write : 0
                h.diskReadBps = Int(Double(dRead) / elapsed)
                h.diskWriteBps = Int(Double(dWrite) / elapsed)
            }
        }

        h.wifiRssi = Self.wifiRSSI()

        return h.isEmpty ? nil : h
    }

    // ------------------------------------------------------------ collectors

    /// `kern.memorystatus_vm_pressure_level`: 1 normal, 2 warning, 4 critical.
    private static func memoryPressure() -> String? {
        var level: Int32 = 0
        var size = MemoryLayout<Int32>.size
        guard sysctlbyname("kern.memorystatus_vm_pressure_level", &level, &size, nil, 0) == 0 else {
            return nil
        }
        switch level {
        case 4: return "critical"
        case 2: return "warning"
        default: return "normal"
        }
    }

    private static func swapUsage() -> (used: Int64, total: Int64)? {
        var usage = xsw_usage()
        var size = MemoryLayout<xsw_usage>.size
        guard sysctlbyname("vm.swapusage", &usage, &size, nil, 0) == 0 else { return nil }
        // A total of zero is a real answer, not a failure: APFS allocates swap
        // on demand, so a healthy Mac reports 0/0 until it actually swaps.
        // Reporting nil here would hide the good news.
        return (Int64(usage.xsu_used), Int64(usage.xsu_total))
    }

    private static func thermalState() -> String? {
        switch ProcessInfo.processInfo.thermalState {
        case .nominal: return "nominal"
        case .fair: return "fair"
        case .serious: return "serious"
        case .critical: return "critical"
        @unknown default: return nil
        }
    }

    /// Cumulative bytes read/written across physical block-storage drivers.
    private static func diskCounters() -> (read: UInt64, write: UInt64)? {
        var iterator: io_iterator_t = 0
        guard IOServiceGetMatchingServices(
            kIOMainPortDefault,
            IOServiceMatching("IOBlockStorageDriver"),
            &iterator
        ) == KERN_SUCCESS else { return nil }
        defer { IOObjectRelease(iterator) }

        var read: UInt64 = 0
        var write: UInt64 = 0
        var found = false

        var service = IOIteratorNext(iterator)
        while service != 0 {
            defer {
                IOObjectRelease(service)
                service = IOIteratorNext(iterator)
            }
            guard let props = IORegistryEntryCreateCFProperty(
                service,
                "Statistics" as CFString,
                kCFAllocatorDefault,
                0
            )?.takeRetainedValue() as? [String: Any] else { continue }

            found = true
            // Exact key names, taken from `ioreg -c IOBlockStorageDriver`:
            // "Bytes (Read)" and "Bytes (Write)". "Written" does not exist,
            // and guessing it silently reported zero write throughput.
            if let r = props["Bytes (Read)"] as? UInt64 { read &+= r }
            if let w = props["Bytes (Write)"] as? UInt64 { write &+= w }
        }

        return found ? (read, write) : nil
    }

    /// Wi-Fi RSSI in dBm. No Location permission: only the SSID is gated, and
    /// it is not read.
    private static func wifiRSSI() -> Int? {
        guard let iface = CWWiFiClient.shared().interface(),
              iface.powerOn()
        else { return nil }
        let rssi = iface.rssiValue()
        // 0 means "not associated", not "perfect signal".
        return rssi == 0 ? nil : rssi
    }
}
