import Foundation

/// Reads the system Now Playing session through MediaRemote.
///
/// **Why a perl subprocess.**
///
/// `MediaRemote.framework` is private, and since macOS 15 `mediaremoted`
/// refuses to answer ordinary third-party processes: every direct call —
/// `dlopen` or statically linked, ad-hoc or signed, with or without the audio
/// capture entitlement — returns nil. Apple's own binaries are trusted, and
/// `/usr/bin/perl` is a signed system executable that can load a dylib at
/// runtime. Loading the adapter through perl makes the request as a trusted
/// process, and it returns the real track. This is the same bridge the
/// community `mediaremote-adapter` package uses.
///
/// The approach is deliberately confined to this file: if Apple closes it,
/// only this strategy needs replacing, and callers keep working because the
/// return type says nothing about where the data came from.
final class MediaRemoteSampler {
    struct NowPlaying {
        var title: String
        var artist: String?
        var album: String?
        var appName: String?
        var bundleId: String?
        var pid: Int32?
        var isPlaying: Bool
        var elapsed: TimeInterval?
        var duration: TimeInterval?
    }

    /// Bundled helper, shipped inside the app so nothing is downloaded.
    private let adapterPath: String

    init(bundle: Bundle = .main) {
        if let res = bundle.resourceURL {
            adapterPath = res
                .appendingPathComponent("MediaRemoteAdapter")
                .appendingPathComponent("libMediaRemoteAdapter.dylib")
                .path
        } else {
            adapterPath = ""
        }
    }

    /// True when the bridge can run at all, so the UI can say "unavailable"
    /// instead of silently showing nothing.
    var isAvailable: Bool {
        !adapterPath.isEmpty
            && FileManager.default.fileExists(atPath: adapterPath)
            && FileManager.default.isExecutableFile(atPath: "/usr/bin/perl")
    }

    // ------------------------------------------------------------ query

    /// One-shot per query.
    ///
    /// A long-running child would be marginally cheaper, but the adapter was
    /// written to run once and exit, and a fresh process cannot hold a stale
    /// connection to `mediaremoted`. Measured cost is ~125ms — negligible at a
    /// 30s sampling cadence.
    func current(timeout: TimeInterval = 4) -> NowPlaying? {
        guard isAvailable else { return nil }

        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/perl")
        // `-e` keeps the bridge out of the filesystem: nothing to install, and
        // no stale copy that could drift from this source.
        p.arguments = ["-e", Self.perlScript(adapter: adapterPath)]

        let out = Pipe()
        p.standardOutput = out
        p.standardError = FileHandle.nullDevice

        do {
            try p.run()
        } catch {
            return nil
        }

        // Read to EOF on a background queue so a wedged child cannot block the
        // caller past the deadline.
        final class Box: @unchecked Sendable { var data = Data() }
        let box = Box()
        let done = DispatchSemaphore(value: 0)
        DispatchQueue.global(qos: .utility).async {
            box.data = out.fileHandleForReading.readDataToEndOfFile()
            done.signal()
        }

        if done.wait(timeout: .now() + timeout) == .timedOut {
            p.terminate()
            return nil
        }

        // The helper emits one JSON object; take the first line that parses.
        let text = String(decoding: box.data, as: UTF8.self)
        for line in text.split(separator: "\n") where line.contains("{") {
            if let np = Self.parse(String(line)) { return np }
        }
        return nil
    }

    func stop() {
        // Nothing to tear down: every query is its own process.
    }

    // ------------------------------------------------------------ parsing

    private static func parse(_ line: String) -> NowPlaying? {
        guard let data = line.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        else { return nil }

        // The helper wraps the payload in {"type":"data","payload":{...}}.
        let payload = (obj["payload"] as? [String: Any]) ?? obj

        guard let title = payload["title"] as? String, !title.isEmpty else { return nil }

        // The adapter reports microseconds; convert once here so callers never
        // have to think about it.
        let elapsed = (payload["elapsedTimeMicros"] as? NSNumber).map { $0.doubleValue / 1_000_000 }
        let duration = (payload["durationMicros"] as? NSNumber).map { $0.doubleValue / 1_000_000 }

        return NowPlaying(
            title: title,
            artist: (payload["artist"] as? String).flatMap { $0.isEmpty ? nil : $0 },
            album: (payload["album"] as? String).flatMap { $0.isEmpty ? nil : $0 },
            appName: payload["applicationName"] as? String,
            bundleId: payload["bundleIdentifier"] as? String,
            pid: (payload["PID"] as? String).flatMap { Int32($0) }
                ?? (payload["PID"] as? NSNumber)?.int32Value,
            isPlaying: (payload["isPlaying"] as? NSNumber)?.boolValue ?? false,
            elapsed: elapsed,
            duration: duration
        )
    }

    // ------------------------------------------------------------ perl bridge

    /// A tiny perl program that loads the adapter and asks it once.
    private static func perlScript(adapter: String) -> String {
        // Escape for a perl double-quoted string.
        let escaped = adapter
            .replacingOccurrences(of: "\\", with: "\\\\")
            .replacingOccurrences(of: "\"", with: "\\\"")
            .replacingOccurrences(of: "$", with: "\\$")
            .replacingOccurrences(of: "@", with: "\\@")

        return """
        use strict; use warnings;
        use DynaLoader;
        $| = 1;
        my $h = DynaLoader::dl_load_file("\(escaped)", 0);
        exit 1 unless $h;
        my $boot = DynaLoader::dl_find_symbol($h, "bootstrap");
        my $get  = DynaLoader::dl_find_symbol($h, "get");
        exit 2 unless $boot && $get;
        DynaLoader::dl_install_xsub("main::do_boot", $boot, "");
        DynaLoader::dl_install_xsub("main::do_get",  $get,  "");
        main::do_boot();
        main::do_get();
        """
    }
}
