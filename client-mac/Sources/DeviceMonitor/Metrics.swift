import Foundation
import AppKit
import IOKit
import IOKit.ps

/// System load sampled at a coarse cadence and shipped with the heartbeat.
///
/// Everything here is read from public APIs: `host_statistics` for CPU,
/// `vm_statistics64` for memory, `getfsstat` for disk, and the per-interface
/// byte counters from `getifaddrs` for network.
struct SystemMetrics {
    var cpuPct: Double?
    var memPct: Double?
    var diskPct: Double?
    var netRxBps: Int?
    var netTxBps: Int?
    var uptimeSec: Int?

    // Static or slowly-changing detail, sent so the dashboard can show real
    // numbers next to the percentages instead of bare ratios.
    var cpuCores: Int?
    var memUsedBytes: Int64?
    var memTotalBytes: Int64?
    var diskUsedBytes: Int64?
    var diskTotalBytes: Int64?
    var netRxTotalBytes: Int64?
    var netTxTotalBytes: Int64?

    var json: [String: Any] {
        var d: [String: Any] = [:]
        if let cpuPct { d["cpuPct"] = (cpuPct * 10).rounded() / 10 }
        if let memPct { d["memPct"] = (memPct * 10).rounded() / 10 }
        if let diskPct { d["diskPct"] = (diskPct * 10).rounded() / 10 }
        if let netRxBps { d["netRxBps"] = netRxBps }
        if let netTxBps { d["netTxBps"] = netTxBps }
        if let uptimeSec { d["uptimeSec"] = uptimeSec }
        if let cpuCores { d["cpuCores"] = cpuCores }
        if let memUsedBytes { d["memUsedBytes"] = memUsedBytes }
        if let memTotalBytes { d["memTotalBytes"] = memTotalBytes }
        if let diskUsedBytes { d["diskUsedBytes"] = diskUsedBytes }
        if let diskTotalBytes { d["diskTotalBytes"] = diskTotalBytes }
        if let netRxTotalBytes { d["netRxTotalBytes"] = netRxTotalBytes }
        if let netTxTotalBytes { d["netTxTotalBytes"] = netTxTotalBytes }
        return d
    }

    var isEmpty: Bool { cpuPct == nil && memPct == nil }
}

/// Keeps the previous CPU tick snapshot and network counters so deltas can be
/// computed. Not thread-safe; the app calls it from one queue.
final class MetricsSampler {
    private var prevCPU: (user: UInt32, system: UInt32, idle: UInt32, nice: UInt32)?
    private var prevNet32: (rx: UInt32, tx: UInt32)?
    private var lastNetAt: Date?
    private var rxAccum: UInt64 = 0
    private var txAccum: UInt64 = 0
    private var lastSampleAt: Date = .distantPast

    /// Sample at most once every `minInterval` seconds. The dashboard refreshes
    /// every 10s, so the default matches that cadence.
    ///
    /// CPU and network are deltas, so the very first call can only prime the
    /// counters. `prime()` does that at startup so the first real sample is
    /// already useful.
    func sample(minInterval: TimeInterval = 9) -> SystemMetrics? {
        let now = Date()
        guard now.timeIntervalSince(lastSampleAt) >= minInterval else { return nil }
        lastSampleAt = now

        var m = SystemMetrics()
        m.cpuPct = cpuPercent()
        m.memPct = memoryPercent()
        m.diskPct = diskPercent()
        if let net = netRates() {
            m.netRxBps = net.rx
            m.netTxBps = net.tx
            m.netRxTotalBytes = net.rxTotal
            m.netTxTotalBytes = net.txTotal
        }
        m.uptimeSec = Int(ProcessInfo.processInfo.systemUptime)

        // Static detail. Cheap enough to re-read every sample.
        m.cpuCores = ProcessInfo.processInfo.processorCount
        m.memTotalBytes = Int64(ProcessInfo.processInfo.physicalMemory)
        if let mem = memoryBytes() {
            m.memUsedBytes = mem
        }
        if let disk = diskBytes() {
            m.diskUsedBytes = disk.used
            m.diskTotalBytes = disk.total
        }
        return m.isEmpty ? nil : m
    }

    /// Take a throwaway reading so delta-based metrics have a baseline.
    /// Called once when the tracker starts; drops the result so the next
    /// sample measures the interval since now.
    func prime() {
        _ = cpuPercent()
        _ = netRates()
        lastSampleAt = .distantPast
    }

    // ------------------------------------------------------------ CPU

    private func cpuPercent() -> Double? {
        var info = host_cpu_load_info()
        var count = mach_msg_type_number_t(MemoryLayout<host_cpu_load_info_data_t>.size / MemoryLayout<integer_t>.size)

        let result = withUnsafeMutablePointer(to: &info) { ptr -> kern_return_t in
            ptr.withMemoryRebound(to: integer_t.self, capacity: Int(count)) { intPtr in
                host_statistics(mach_host_self(), HOST_CPU_LOAD_INFO, intPtr, &count)
            }
        }
        guard result == KERN_SUCCESS else { return nil }

        let user = info.cpu_ticks.0
        let system = info.cpu_ticks.1
        let idle = info.cpu_ticks.2
        let nice = info.cpu_ticks.3

        defer { prevCPU = (user, system, idle, nice) }
        guard let prev = prevCPU else { return nil }

        // Ticks are 32-bit and wrap; the unsigned subtraction handles that.
        let dUser = Double(user &- prev.user)
        let dSystem = Double(system &- prev.system)
        let dIdle = Double(idle &- prev.idle)
        let dNice = Double(nice &- prev.nice)
        let total = dUser + dSystem + dIdle + dNice
        guard total > 0 else { return nil }

        return ((dUser + dSystem + dNice) / total) * 100
    }

    // ------------------------------------------------------------ memory

    private func memoryBytes() -> Int64? {
        var stats = vm_statistics64()
        var count = mach_msg_type_number_t(MemoryLayout<vm_statistics64_data_t>.size / MemoryLayout<integer_t>.size)

        let result = withUnsafeMutablePointer(to: &stats) { ptr -> kern_return_t in
            ptr.withMemoryRebound(to: integer_t.self, capacity: Int(count)) { intPtr in
                host_statistics64(mach_host_self(), HOST_VM_INFO64, intPtr, &count)
            }
        }
        guard result == KERN_SUCCESS else { return nil }

        let pageSize = UInt64(vm_kernel_page_size)
        let active = UInt64(stats.active_count) * pageSize
        let wired = UInt64(stats.wire_count) * pageSize
        let compressed = UInt64(stats.compressor_page_count) * pageSize
        return Int64(active + wired + compressed)
    }

    private func memoryPercent() -> Double? {
        guard let used = memoryBytes(), used > 0 else { return nil }
        let total = ProcessInfo.processInfo.physicalMemory
        guard total > 0 else { return nil }
        return min(100, Double(used) / Double(total) * 100)
    }

    // ------------------------------------------------------------ disk

    private func diskBytes() -> (used: Int64, total: Int64)? {
        let attrs: [FileAttributeKey: Any]
        do {
            attrs = try FileManager.default.attributesOfFileSystem(forPath: "/")
        } catch {
            return nil
        }
        guard let free = attrs[.systemFreeSize] as? Int64,
              let total = attrs[.systemSize] as? Int64,
              total > 0
        else { return nil }
        return (total - free, total)
    }

    private func diskPercent() -> Double? {
        guard let d = diskBytes(), d.total > 0 else { return nil }
        return Double(d.used) / Double(d.total) * 100
    }

    // ------------------------------------------------------------ network

    /// Per-interface byte counters.
    ///
    /// macOS exposes the totals three ways and none of them is both 64-bit and
    /// cumulative: `if_data` is 32-bit and wraps at 4 GB, while the
    /// `NET_RT_IFLIST2` counters reset periodically. So we read the 32-bit
    /// counters, detect wraparound, and accumulate the delta into a total this
    /// process owns. The total is therefore "since this app started", which is
    /// exactly what the "累计流量" tile claims.
    private func netRates() -> (rx: Int, tx: Int, rxTotal: Int64, txTotal: Int64)? {
        var ifaddr: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&ifaddr) == 0, let first = ifaddr else { return nil }
        defer { freeifaddrs(ifaddr) }

        var rxNow: UInt32 = 0
        var txNow: UInt32 = 0

        for ptr in sequence(first: first, next: { $0.pointee.ifa_next }) {
            let ifa = ptr.pointee
            guard ifa.ifa_addr?.pointee.sa_family == UInt8(AF_LINK) else { continue }
            let flags = Int32(ifa.ifa_flags)
            guard (flags & IFF_UP) != 0, (flags & IFF_LOOPBACK) == 0 else { continue }

            let name = String(cString: ifa.ifa_name)
            guard !name.hasPrefix("utun"), !name.hasPrefix("gif"),
                  !name.hasPrefix("awdl"), !name.hasPrefix("llw"),
                  !name.hasPrefix("anpi"), !name.hasPrefix("ap"), !name.hasPrefix("bridge"),
                  !name.hasPrefix("feth")
            else { continue }

            guard let dataPtr = ifa.ifa_data?.assumingMemoryBound(to: if_data.self) else { continue }
            rxNow &+= dataPtr.pointee.ifi_ibytes
            txNow &+= dataPtr.pointee.ifi_obytes
        }

        let now = Date()
        defer {
            prevNet32 = (rxNow, txNow)
            lastNetAt = now
        }

        guard let prev = prevNet32, let last = lastNetAt else {
            // First observation: no delta yet, but record the baseline.
            return nil
        }

        // Unsigned 32-bit subtraction handles a single wrap correctly.
        let dRx = UInt64(rxNow &- prev.rx)
        let dTx = UInt64(txNow &- prev.tx)
        rxAccum &+= dRx
        txAccum &+= dTx

        let elapsed = max(1, now.timeIntervalSince(last))
        return (
            Int(Double(dRx) / elapsed),
            Int(Double(dTx) / elapsed),
            Int64(bitPattern: rxAccum & 0x7FFFFFFFFFFF_FFFF),
            Int64(bitPattern: txAccum & 0x7FFFFFFFFFFF_FFFF)
        )
    }

}
