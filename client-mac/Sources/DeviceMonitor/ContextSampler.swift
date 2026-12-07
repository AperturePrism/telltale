import Foundation
import AppKit

/// Samples the "what" behind the frontmost app: track, site, command.
///
/// AppleScript calls are slow and can block indefinitely on a permission
/// prompt, so they run on a private queue. The latest result is published
/// through a lock-guarded value that readers can take **without ever touching
/// the working queue** — a `queue.sync { … }` read would deadlock the main
/// thread behind a stalled AppleScript call, which is exactly what made the
/// menu bar unresponsive.
final class ContextSampler {
    private let work = DispatchQueue(label: "devmon.context", qos: .utility)
    private let publishQueue = DispatchQueue(label: "devmon.context.publish")

    private var busy = false
    private var hasSampledOnce = false
    private var lastSampleAt: Date = .distantPast
    private var _current: [String: Any] = [:]

    /// Ask for a fresh sample if one is due.
    ///
    /// Never blocks the caller: the first heartbeat may go out without
    /// context, and the next one (10s later) will carry it.
    func refresh(bundleId: String?, appName: String?, minInterval: TimeInterval = 25) {
        guard Date().timeIntervalSince(lastSampleAt) >= minInterval else { return }
        guard !busy else { return }
        lastSampleAt = Date()
        busy = true

        let bid = bundleId ?? ""

        // Always sample on a background queue. The extractors hop to the main
        // thread internally and block *themselves* on a semaphore; doing that
        // from the main thread would deadlock against its own dispatch.
        work.async { [weak self] in
            guard let self else { return }
            let ctx = self.sampleOnce(bundleId: bid)
            self.publish(ctx)
            self.busy = false
        }
    }

    /// Gather every extractor's current value. Each call is individually
    /// bounded by the AppleScript timeout, so this cannot hang.
    private func sampleOnce(bundleId: String) -> [String: Any] {
        var ctx: [String: Any] = [:]

        if let track = Context.nowPlayingOnMain(), track.playing {
            var m: [String: Any] = ["title": track.title]
            if let artist = track.artist, !artist.isEmpty { m["artist"] = artist }
            ctx["media"] = m
        }

        if !bundleId.isEmpty {
            // Browser and terminal lookups shell out to osascript, which is
            // safe off-main; the window-based media check is not.
            if let host = Context.browserHost(bundleId: bundleId) { ctx["site"] = host }
            if let cmd = Context.terminalCommand(bundleId: bundleId) { ctx["terminal"] = cmd }
        }

        return ctx
    }

    /// The latest settled context. Never blocks on the sampler queue.
    func snapshot() -> [String: Any] {
        publishQueue.sync { _current }
    }

    private func publish(_ ctx: [String: Any]) {
        publishQueue.sync { _current = ctx }
    }

    func reset() {
        publishQueue.sync { _current = [:] }
        work.async { [weak self] in
            self?.lastSampleAt = .distantPast
            self?.busy = false
        }
    }
}
