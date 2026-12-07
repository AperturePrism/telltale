import Foundation
import AppKit
import CoreServices
import CoreAudio

/// What the user is currently consuming inside the frontmost app.
///
/// The frontmost *app* is easy (`NSWorkspace`); this digs one level deeper:
/// the playing track, the active tab's site, the command a terminal is
/// running. All of it is verbatim what the user is looking at, so every
/// extractor here is written to produce a **short, non-sensitive summary**
/// rather than a raw value.
enum Context {
    // MARK: - media

    struct Track {
        var title: String
        var artist: String?
        var app: String?
        var playing: Bool
    }

    /// Now-playing info via MediaRemote.
    ///
    /// This is a private framework, so it is loaded lazily and every failure
    /// path returns nil — a missing symbol after an OS update must degrade to
    /// "no track", never crash the app.
    /// Now-playing, split by cost.
    ///
    /// The window-based check is a few milliseconds and needs the main thread
    /// (`CGWindowListCopyWindowInfo` returns empty names from a background
    /// queue on some systems). The AppleScript probes spawn `osascript` and can
    /// take seconds, so they stay on the caller's queue. Mixing the two under a
    /// single main-thread hop made the fast path time out waiting for the slow.
    static func nowPlayingOnMain() -> Track? {
        if Thread.isMainThread { return nowPlaying() }

        // Fast, main-thread-only check first.
        var windowTrack: Track?
        let sem = DispatchSemaphore(value: 0)
        DispatchQueue.main.async {
            windowTrack = splayerNowPlaying()
            sem.signal()
        }
        if sem.wait(timeout: .now() + 1) == .success, let t = windowTrack {
            return t
        }

        // Slower fallbacks stay off the main thread.
        if let t = scriptingPlayer() { return t }
        return mediaRemoteNowPlaying()
    }

    /// The system Now Playing session, via the MediaRemote bridge.
    ///
    /// This covers every player that reports to the OS — including NetEase
    /// Cloud Music, which exposes nothing to AppleScript, Accessibility or its
    /// window title. It is checked first because it is the only source that
    /// knows about all of them.
    private static let mediaRemote = MediaRemoteSampler()

    static func systemNowPlaying() -> Track? {
        guard let np = mediaRemote.current(), np.isPlaying else { return nil }
        // Prefer the app name the OS reports; fall back to the bundle id.
        let app = np.appName ?? np.bundleId
        return Track(title: np.title, artist: np.artist, app: app, playing: true)
    }

    static func nowPlaying() -> Track? {
        if let t = systemNowPlaying() { return t }

        // A player can keep its last track in a window title long after it
        // stopped playing, so "has a title" is not the same as "is playing".
        // Ask CoreAudio which process is actually producing sound and let that
        // decide the order; fall back to fixed order when nothing is audible.
        let audible = runningAudioPids()

        if let splayer = NSRunningApplication
            .runningApplications(withBundleIdentifier: "top.imsyy.splayer-next").first,
           audible.contains(splayer.processIdentifier),
           let t = splayerNowPlaying() {
            return t
        }

        if let t = scriptingPlayer(onlyAudible: audible) { return t }

        // Nothing is audible: keep reporting the last known track rather than
        // flickering to null while a song is merely paused.
        if let t = splayerNowPlaying() { return t }
        return mediaRemoteNowPlaying()
    }

    /// PIDs currently rendering audio, from CoreAudio's process list.
    ///
    /// This is the only reliable "is it actually playing" signal on macOS: the
    /// MediaRemote and AppleScript APIs both keep returning the last track
    /// after playback stops.
    static func runningAudioPids() -> Set<pid_t> {
        var size = UInt32(0)
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyProcessObjectList,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        guard AudioObjectGetPropertyDataSize(
            AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size
        ) == noErr, size > 0 else { return [] }

        let count = Int(size) / MemoryLayout<AudioObjectID>.size
        var ids = [AudioObjectID](repeating: 0, count: count)
        guard AudioObjectGetPropertyData(
            AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size, &ids
        ) == noErr else { return [] }

        var out = Set<pid_t>()
        for id in ids {
            var pid: pid_t = 0
            var ps = UInt32(MemoryLayout<pid_t>.size)
            var pa = AudioObjectPropertyAddress(
                mSelector: kAudioProcessPropertyPID,
                mScope: kAudioObjectPropertyScopeGlobal,
                mElement: kAudioObjectPropertyElementMain
            )
            guard AudioObjectGetPropertyData(id, &pa, 0, nil, &ps, &pid) == noErr, pid > 0 else { continue }

            var running: UInt32 = 0
            var rs = UInt32(MemoryLayout<UInt32>.size)
            var ra = AudioObjectPropertyAddress(
                mSelector: kAudioProcessPropertyIsRunning,
                mScope: kAudioObjectPropertyScopeGlobal,
                mElement: kAudioObjectPropertyElementMain
            )
            guard AudioObjectGetPropertyData(id, &ra, 0, nil, &rs, &running) == noErr else { continue }
            if running != 0 { out.insert(pid) }
        }
        return out
    }

    /// Ask each known player directly. Only consulted while it is playing.
    private static func scriptingPlayer(onlyAudible: Set<pid_t> = []) -> Track? {
        let probes: [(bundle: String, script: String)] = [
            ("com.apple.Music", """
            tell application "Music"
                if it is running and player state is playing then
                    set a to artist of current track
                    set n to name of current track
                    return a & "\t" & n
                end if
            end tell
            return ""
            """),
            ("com.spotify.client", """
            tell application "Spotify"
                if it is running and player state is playing then
                    set a to artist of current track
                    set n to name of current track
                    return a & "\t" & n
                end if
            end tell
            return ""
            """),
            ("com.coppertino.Vox", """
            tell application "Vox"
                if it is running and player state is playing then
                    return (artist of current track) & "\t" & (name of current track)
                end if
            end tell
            return ""
            """),
        ]

        for probe in probes {
            // Never script an app that is not running: macOS answers a
            // missing target with a modal "Where is X?" browser, which blocks
            // the script forever and freezes the whole app with it.
            guard isRunning(probe.bundle) else { continue }
            // When we know which processes are audible, only trust those.
            if !onlyAudible.isEmpty {
                guard let app = NSRunningApplication
                    .runningApplications(withBundleIdentifier: probe.bundle).first,
                      onlyAudible.contains(app.processIdentifier)
                else { continue }
            }
            guard let raw = runAppleScript(probe.script), !raw.isEmpty else { continue }
            let parts = raw.components(separatedBy: "\t")
            guard let title = parts.last, !title.isEmpty else { continue }
            let artist = parts.count > 1 ? parts[0] : nil
            return Track(
                title: title,
                artist: (artist?.isEmpty ?? true) ? nil : artist,
                app: probe.bundle,
                playing: true
            )
        }

        // NetEase Cloud Music has no scripting dictionary; its window title is
        // "song - artist - NetEase Cloud Music".
        if let raw = runAppleScript("""
        tell application "System Events"
            if exists process "NeteaseMusic" then
                tell process "NeteaseMusic"
                    if (count of windows) > 0 then return name of front window
                end tell
            end if
        end tell
        return ""
        """), !raw.isEmpty {
            return parseNeteaseTitle(raw)
        }

        return nil
    }

    /// Read the desktop-lyric window of SPlayer-Next.
    ///
    /// SPlayer floats a transparent, non-interactive window (CGWindow layer
    /// 1000) that renders "Title - Artist". `CGWindowListCopyWindowInfo` reads
    /// window names without Accessibility or Automation permission, and the
    /// value is the exact string the player is showing.
    private static func splayerNowPlaying() -> Track? {
        guard let app = NSRunningApplication.runningApplications(withBundleIdentifier: "top.imsyy.splayer-next").first
        else { return nil }
        let pid = app.processIdentifier

        // Deliberately NOT `.optionOnScreenOnly`: SPlayer hides its lyric and
        // track windows when another app is focused, and the name is still
        // readable while they are off screen. Filtering to on-screen windows
        // made detection fail exactly when the user was elsewhere.
        let opts: CGWindowListOption = [.excludeDesktopElements]
        guard let windows = CGWindowListCopyWindowInfo(opts, kCGNullWindowID) as? [[String: Any]] else {
            return nil
        }

        for w in windows {
            // Match on pid, not owner name: the name comparison misses windows
            // owned by helper processes and costs a string compare per window.
            guard let ownerPid = w[kCGWindowOwnerPID as String] as? pid_t,
                  ownerPid == pid,
                  let raw = w[kCGWindowName as String] as? String,
                  !raw.isEmpty
            else { continue }

            // Skip the lyric window's own name; we want the track window.
            if raw.contains("Desktop Lyric") { continue }

            guard let t = parseTitleArtist(raw) else { continue }
            return Track(title: t.title, artist: t.artist, app: "top.imsyy.splayer-next", playing: true)
        }
        return nil
    }

    /// Split "Title - Artist" into its parts.
    ///
    /// Song titles legitimately contain " - ", so we split on the **last**
    /// occurrence: the trailing segment is the artist in every player that
    /// formats this way.
    private static func parseTitleArtist(_ raw: String) -> (title: String, artist: String?)? {
        var s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !s.isEmpty, s.count < 200 else { return nil }
        for suffix in [" - SPlayer-Next", " - SPlayer"] {
            if s.hasSuffix(suffix) { s = String(s.dropLast(suffix.count)) }
        }
        guard let sep = s.range(of: " - ", options: .backwards) else {
            return (s, nil)
        }
        let title = String(s[s.startIndex..<sep.lowerBound]).trimmingCharacters(in: .whitespaces)
        let artist = String(s[sep.upperBound...]).trimmingCharacters(in: .whitespaces)
        guard !title.isEmpty else { return nil }
        return (title, artist.isEmpty ? nil : artist)
    }

    /// Whether an app with this bundle id is currently running.
    ///
    /// `NSRunningApplication` reads the launch services table directly — no
    /// Apple event, so a missing app simply answers false.
    private static func isRunning(_ bundleId: String) -> Bool {
        !NSRunningApplication.runningApplications(withBundleIdentifier: bundleId).isEmpty
    }

    private static func parseNeteaseTitle(_ raw: String) -> Track? {
        var t = raw
        for suffix in [" - 网易云音乐", " - NetEase Cloud Music", " - 网易云"] {
            if t.hasSuffix(suffix) { t = String(t.dropLast(suffix.count)) }
        }
        let parts = t.components(separatedBy: " - ")
        guard let song = parts.first, !song.isEmpty else { return nil }
        let artist = parts.count > 1 ? parts[1] : nil
        return Track(title: song, artist: artist, app: "com.netease.163music", playing: true)
    }

    /// Fallback: MediaRemote. Recent macOS builds restrict this to signed and
    /// entitled processes, so it may return nothing — that is handled.
    private static func mediaRemoteNowPlaying() -> Track? {
        guard let handle = mediaRemoteHandle else { return nil }

        typealias GetInfoFn = @convention(c) (DispatchQueue, @escaping ([String: Any]?) -> Void) -> Void
        typealias IsPlayingFn = @convention(c) (DispatchQueue, @escaping (Bool) -> Void) -> Void

        guard let getInfoPtr = dlsym(handle, "MRMediaRemoteGetNowPlayingInfo"),
              let isPlayingPtr = dlsym(handle, "MRMediaRemoteGetNowPlayingApplicationIsPlaying")
        else { return nil }

        let getInfo = unsafeBitCast(getInfoPtr, to: GetInfoFn.self)
        let isPlaying = unsafeBitCast(isPlayingPtr, to: IsPlayingFn.self)

        // The callbacks land on a private queue; a semaphore is enough here and
        // does not depend on the caller having a run loop.
        let sem = DispatchSemaphore(value: 0)
        var info: [String: Any]?
        var playing = false

        getInfo(DispatchQueue.global(qos: .userInitiated)) { dict in
            info = dict
            sem.signal()
        }
        isPlaying(DispatchQueue.global(qos: .userInitiated)) { p in
            playing = p
            sem.signal()
        }

        for _ in 0..<2 {
            guard sem.wait(timeout: .now() + 1.0) == .success else { return nil }
        }

        guard let dict = info,
              let title = dict["kMRMediaRemoteNowPlayingInfoTitle"] as? String,
              !title.isEmpty
        else { return nil }

        return Track(
            title: title,
            artist: dict["kMRMediaRemoteNowPlayingInfoArtist"] as? String,
            app: dict["kMRMediaRemoteNowPlayingInfoClientBundleIdentifier"] as? String,
            playing: playing
        )
    }

    private static let mediaRemoteHandle: UnsafeMutableRawPointer? = {
        dlopen(
            "/System/Library/PrivateFrameworks/MediaRemote.framework/MediaRemote",
            RTLD_NOW
        )
    }()

    // MARK: - browser

    /// The active tab's host for a browser that supports AppleScript.
    ///
    /// Only the **host** is returned, never the path or query: a URL like
    /// `bank.com/account/12345?token=...` would otherwise be shipped to a
    /// database and shown on a public page. Host alone answers "what are they
    /// looking at" without leaking anything.
    static func browserHost(bundleId: String) -> String? {
        // Scripting a non-running app produces a modal file-picker, so this
        // check must come first.
        guard isRunning(bundleId) else { return nil }

        let script: String
        switch bundleId {
        case "com.apple.Safari", "com.apple.SafariTechnologyPreview":
            script = """
            tell application id "\(bundleId)"
                if (count of windows) is 0 then return ""
                return URL of current tab of front window
            end tell
            """
        case "com.google.Chrome", "com.google.Chrome.canary", "com.microsoft.edgemac",
             "com.brave.Browser", "company.thebrowser.Browser", "com.vivaldi.Vivaldi",
             "org.chromium.Chromium":
            script = """
            tell application id "\(bundleId)"
                if (count of windows) is 0 then return ""
                return URL of active tab of front window
            end tell
            """
        case "org.mozilla.firefox", "org.mozilla.firefoxdeveloperedition":
            // Firefox has no AppleScript dictionary; fall back to the window title.
            guard isRunning(bundleId) else { return nil }
            return firefoxHostFromTitle()
        default:
            return nil
        }

        guard let raw = runAppleScript(script), !raw.isEmpty,
              let host = URL(string: raw)?.host
        else { return nil }

        // Drop a leading "www." — it is noise in a one-line status.
        return host.hasPrefix("www.") ? String(host.dropFirst(4)) : host
    }

    /// Firefox exposes only the window title ("Page Title — Mozilla Firefox").
    /// That is a page *title*, not a host, so it is returned as-is and the
    /// server stores it under a different key.
    private static func firefoxHostFromTitle() -> String? {
        guard let raw = runAppleScript("""
        tell application "System Events"
            if not (exists process "firefox") then return ""
            tell process "firefox"
                if (count of windows) is 0 then return ""
                return name of front window
            end tell
        end tell
        """) else { return nil }

        var title = raw
        for suffix in [" — Mozilla Firefox", " - Mozilla Firefox", " — Firefox"] {
            if title.hasSuffix(suffix) { title = String(title.dropLast(suffix.count)) }
        }
        return title.isEmpty ? nil : title
    }

    // MARK: - terminal

    /// The process running in a terminal's front window.
    ///
    /// Only the executable's basename is kept. A full command line can carry
    /// connection strings, tokens and file paths, and this ends up on a page
    /// anyone can read.
    static func terminalCommand(bundleId: String) -> String? {
        guard isRunning(bundleId) else { return nil }

        let script: String
        switch bundleId {
        case "com.apple.Terminal":
            script = """
            tell application "Terminal"
                if (count of windows) is 0 then return ""
                return tty of selected tab of front window
            end tell
            """
        case "com.googlecode.iterm2":
            script = """
            tell application "iTerm2"
                if (count of windows) is 0 then return ""
                return tty of current session of current window
            end tell
            """
        case "dev.warp.Warp-Stable":
            // Warp does not expose its tty; use the window title, which it
            // formats as "<command> <dir>".
            guard let title = runAppleScript("""
            tell application "System Events"
                tell process "Warp"
                    if (count of windows) is 0 then return ""
                    return name of front window
                end tell
            end tell
            """) else { return nil }
            return sanitizeTerminalTitle(title)
        case "com.mitchellh.ghostty", "org.alacritty", "net.kovidgoyal.kitty",
             "com.github.wez.wezterm":
            // These have no AppleScript dictionary; read the window title.
            guard let title = windowTitleViaAX() else { return nil }
            return sanitizeTerminalTitle(title)
        default:
            return nil
        }

        guard let tty = runAppleScript(script), tty.hasPrefix("/dev/") else { return nil }
        return foregroundProcessOnTTY(tty)
    }

    /// Find the process attached to a tty and return just its name.
    ///
    /// `ps -t <tty> -o comm=` lists the session leader first on macOS, but
    /// several processes share a tty (shell + child), so we take the deepest
    /// non-shell one: that is what the user is actually running.
    private static func foregroundProcessOnTTY(_ tty: String) -> String? {
        let dev = (tty as NSString).lastPathComponent
        let task = Process()
        task.executableURL = URL(fileURLWithPath: "/bin/ps")
        task.arguments = ["-t", dev, "-o", "comm=", "-o", "pid=", "-o", "ppid="]
        let pipe = Pipe()
        task.standardOutput = pipe
        task.standardError = FileHandle.nullDevice
        do { try task.run() } catch { return nil }
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        task.waitUntilExit()

        guard let text = String(data: data, encoding: .utf8) else { return nil }
        var lines: [(name: String, pid: Int, ppid: Int)] = []
        for line in text.split(separator: "\n") {
            let parts = line.split(separator: " ", omittingEmptySubsequences: true)
            guard parts.count >= 3,
                  let pid = Int(parts[parts.count - 2]),
                  let ppid = Int(parts[parts.count - 1])
            else { continue }
            let name = (String(parts[0]) as NSString).lastPathComponent
            lines.append((name, pid, ppid))
        }
        guard !lines.isEmpty else { return nil }

        let shells: Set<String> = ["zsh", "bash", "sh", "fish", "tcsh", "ksh", "dash", "nu", "elvish"]
        // Anything whose parent is another tty process is a child; the "most
        // specific" running program is what the user typed.
        let pids = Set(lines.map(\.pid))
        let children = lines.filter { pids.contains($0.ppid) && !shells.contains($0.name) }
        if let deepest = children.last { return deepest.name }

        let nonShell = lines.filter { !shells.contains($0.name) }
        if let last = nonShell.last { return last.name }
        return lines.first?.name
    }

    /// Trim a terminal title down to something safe.
    ///
    /// Titles like "user@host:~/projects/secret — zsh" contain a username and
    /// a path; keep only the leading command word.
    private static func sanitizeTerminalTitle(_ raw: String) -> String? {
        var t = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if t.isEmpty { return nil }
        // Strip a "user@host:path" prefix if present.
        if let colon = t.firstIndex(of: ":"), t[..<colon].contains("@") {
            t = String(t[t.index(after: colon)...])
        }
        // Take the first token, then its basename.
        let token = t.split(separator: " ").first.map(String.init) ?? t
        let base = (token as NSString).lastPathComponent
        guard !base.isEmpty, base.count <= 40 else { return nil }
        return base
    }

    private static func windowTitleViaAX() -> String? {
        guard let app = NSWorkspace.shared.frontmostApplication else { return nil }
        let ax = AXUIElementCreateApplication(app.processIdentifier)
        var focused: CFTypeRef?
        guard AXUIElementCopyAttributeValue(ax, kAXFocusedWindowAttribute as CFString, &focused) == .success,
              let win = focused
        else { return nil }
        var title: CFTypeRef?
        guard AXUIElementCopyAttributeValue(win as! AXUIElement, kAXTitleAttribute as CFString, &title) == .success,
              let s = title as? String
        else { return nil }
        return s
    }

    // MARK: - applescript

    /// Run an AppleScript, returning nil unless it succeeded.
    ///
    /// Uses `NSAppleScript` rather than `osascript` so the automation
    /// permission prompt is attributed to this app instead of Terminal.
    /// Run an AppleScript, returning nil unless it succeeded in time.
    ///
    /// `NSAppleScript` has no built-in timeout, and the first call for a given
    /// target blocks until the user answers the automation permission dialog.
    /// If they ignore it, the caller waits forever. So the script runs on a
    /// worker thread and we give up after `timeout`; the orphaned call finishes
    /// on its own once the dialog is dismissed.
    /// Run an AppleScript in a child `osascript` process.
    ///
    /// `NSAppleScript` requires the main run loop and blocks until any
    /// automation prompt is answered; doing that from inside the app either
    /// deadlocks the main thread or silently returns nil from a background
    /// queue. A subprocess has neither problem: it owns its own run loop, it
    /// can be killed on timeout, and a hang cannot take the app down with it.
    private static func runAppleScript(_ source: String, timeout: TimeInterval = 3) -> String? {
        let task = Process()
        task.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
        task.arguments = ["-e", source]

        let out = Pipe()
        let err = Pipe()
        task.standardOutput = out
        task.standardError = err

        do {
            try task.run()
        } catch {
            return nil
        }

        // Watchdog: kill the child if it overruns.
        let deadline = Date().addingTimeInterval(timeout)
        while task.isRunning && Date() < deadline {
            Thread.sleep(forTimeInterval: 0.02)
        }
        if task.isRunning {
            task.terminate()
            // Give it a moment to die, then escalate.
            Thread.sleep(forTimeInterval: 0.1)
            if task.isRunning { kill(task.processIdentifier, SIGKILL) }
            return nil
        }

        let data = out.fileHandleForReading.readDataToEndOfFile()
        guard task.terminationStatus == 0,
              let text = String(data: data, encoding: .utf8)
        else { return nil }

        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    private final class ResultBox: @unchecked Sendable {
        var value: String?
    }
}
