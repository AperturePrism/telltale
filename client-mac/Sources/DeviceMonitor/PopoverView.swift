import SwiftUI
import AppKit

// ---------------------------------------------------------------- theme

/// The popover uses its own tokens rather than the system accent, so it looks
/// the same regardless of the user's desktop tint. Values mirror the web
/// dashboard's palette.
private enum P {
    static let online = Color(red: 0.20, green: 0.83, blue: 0.60)
    static let away   = Color(red: 0.98, green: 0.75, blue: 0.14)
    static let offline = Color(white: 0.42)
    static let accent = Color(red: 0.38, green: 0.65, blue: 0.98)
    static let card   = Color.primary.opacity(0.045)
    static let hair   = Color.primary.opacity(0.08)
    static let faint  = Color.secondary.opacity(0.75)
}

struct PopoverView: View {
    @ObservedObject var state: AppState

    var body: some View {
        Group {
            if state.config == nil {
                PairingView(state: state)
            } else {
                DeviceView(state: state)
            }
        }
        .frame(width: 312)
        .padding(18)
        .background(.ultraThinMaterial)
    }
}

// ---------------------------------------------------------------- pairing

private struct PairingView: View {
    @ObservedObject var state: AppState

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            VStack(alignment: .leading, spacing: 4) {
                Text("配对此 Mac")
                    .font(.system(size: 17, weight: .semibold))
                Text("在服务器后台生成配对码，填到下面。")
                    .font(.system(size: 11.5))
                    .foregroundStyle(.secondary)
            }

            VStack(alignment: .leading, spacing: 11) {
                field("服务器地址", text: $state.pairServer, prompt: "https://status.example.com")
                field("配对码", text: $state.pairCode, prompt: "ABCD1234")
                field("设备名", text: $state.pairName, prompt: "给这台设备起个名字")
            }

            if let err = state.pairError {
                Label(err, systemImage: "exclamationmark.triangle.fill")
                    .font(.system(size: 11))
                    .foregroundStyle(.red)
                    .fixedSize(horizontal: false, vertical: true)
            }

            Button {
                Task { await state.pair() }
            } label: {
                HStack(spacing: 6) {
                    if state.pairing {
                        ProgressView().controlSize(.small).scaleEffect(0.7)
                    }
                    Text(state.pairing ? "配对中…" : "配对")
                        .font(.system(size: 12.5, weight: .medium))
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 3)
            }
            .buttonStyle(.borderedProminent)
            .tint(P.accent)
            .disabled(state.pairing || state.pairCode.isEmpty)
        }
    }

    private func field(_ label: String, text: Binding<String>, prompt: String) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(label)
                .font(.system(size: 10.5, weight: .medium))
                .foregroundStyle(.secondary)
            TextField(prompt, text: text)
                .textFieldStyle(.plain)
                .font(.system(size: 12, design: .monospaced))
                .padding(.horizontal, 9)
                .padding(.vertical, 6)
                .background(RoundedRectangle(cornerRadius: 7).fill(P.card))
                .overlay(
                    RoundedRectangle(cornerRadius: 7)
                        .strokeBorder(P.hair, lineWidth: 1)
                )
                .autocorrectionDisabled()
        }
    }
}

// ---------------------------------------------------------------- paired

private struct DeviceView: View {
    @ObservedObject var state: AppState
    @State private var confirmingUnpair = false
    @State private var showSettings = false

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            header
            statusCard
            if let err = state.lastError {
                Label(err, systemImage: "exclamationmark.triangle.fill")
                    .font(.system(size: 10.5))
                    .foregroundStyle(.red)
                    .fixedSize(horizontal: false, vertical: true)
            }
            manualSection
            footer
        }
        // Open the editor showing what is currently live, not a blank form.
        .onAppear { state.beginEditingManual() }
    }

    // ------------------------------------------------------------ header

    private var header: some View {
        HStack(spacing: 11) {
            ZStack {
                Circle()
                    .fill(statusColor.opacity(0.16))
                    .frame(width: 30, height: 30)
                Circle()
                    .fill(statusColor)
                    .frame(width: 9, height: 9)
                    .shadow(color: statusColor.opacity(0.7), radius: 5)
            }

            VStack(alignment: .leading, spacing: 1) {
                Text(state.config?.deviceName ?? "未知设备")
                    .font(.system(size: 14.5, weight: .semibold))
                    .lineLimit(1)
                Text(subtitle)
                    .font(.system(size: 10.5))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }

            Spacer(minLength: 4)

            Button {
                withAnimation(.easeOut(duration: 0.16)) { showSettings.toggle() }
            } label: {
                Image(systemName: showSettings ? "gearshape.fill" : "gearshape")
                    .font(.system(size: 12))
                    .foregroundStyle(showSettings ? P.accent : Color.secondary)
                    .frame(width: 24, height: 24)
                    .background(Circle().fill(showSettings ? P.accent.opacity(0.14) : Color.clear))
            }
            .buttonStyle(.plain)
            .help("设置")
        }
    }

    private var subtitle: String {
        if state.paused { return "已暂停上报" }
        switch state.connection {
        case .ok:
            if let m = state.manualState, !state.manualText.isEmpty { return state.manualText }
            return "已连接 · \(stateText)"
        case .connecting: return "连接中…"
        case .failed: return "连接失败"
        case .unpaired: return "未配对"
        }
    }

    // ------------------------------------------------------------ status card

    private var statusCard: some View {
        VStack(spacing: 0) {
            if let app = state.lastSnapshot?.appName, state.lastSnapshot?.using == true {
                row(icon: "app.dashed", label: "前台", value: app)
                hairline
            }
            if let b = state.lastSnapshot?.battery {
                batteryRow(level: b, charging: state.lastSnapshot?.charging ?? false)
                hairline
            }
            loadRow
        }
        .background(
            RoundedRectangle(cornerRadius: 10)
                .fill(P.card)
                .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(P.hair, lineWidth: 1))
        )
    }

    private func row(icon: String, label: String, value: String) -> some View {
        HStack(spacing: 8) {
            Image(systemName: icon)
                .font(.system(size: 10))
                .foregroundStyle(P.faint)
                .frame(width: 13)
            Text(label)
                .font(.system(size: 11.5))
                .foregroundStyle(.secondary)
            Spacer(minLength: 8)
            Text(value)
                .font(.system(size: 11.5, weight: .medium))
                .lineLimit(1)
                .truncationMode(.middle)
        }
        .padding(.horizontal, 11)
        .padding(.vertical, 8)
    }

    private func batteryRow(level: Int, charging: Bool) -> some View {
        HStack(spacing: 8) {
            Image(systemName: charging ? "bolt.fill" : "battery.100percent")
                .font(.system(size: 10))
                .foregroundStyle(charging ? P.online : (level <= 20 ? P.away : P.faint))
                .frame(width: 13)
            Text("电量")
                .font(.system(size: 11.5))
                .foregroundStyle(.secondary)
            Spacer(minLength: 8)

            // A real battery gauge instead of a bare number.
            HStack(spacing: 5) {
                ZStack(alignment: .leading) {
                    RoundedRectangle(cornerRadius: 2.5)
                        .strokeBorder(Color.secondary.opacity(0.45), lineWidth: 1)
                        .frame(width: 26, height: 11)
                    RoundedRectangle(cornerRadius: 1.2)
                        .fill(charging ? P.online : (level <= 20 ? P.away : P.online.opacity(0.85)))
                        .frame(width: max(2, 24 * CGFloat(level) / 100), height: 7)
                        .padding(.leading, 1)
                }
                Rectangle()
                    .fill(Color.secondary.opacity(0.45))
                    .frame(width: 1.5, height: 4)
                Text("\(level)%")
                    .font(.system(size: 11.5, weight: .medium).monospacedDigit())
                    .foregroundStyle(level <= 20 && !charging ? P.away : .primary)
            }
        }
        .padding(.horizontal, 11)
        .padding(.vertical, 8)
    }

    @ViewBuilder
    private var loadRow: some View {
        let m = state.lastMetrics
        if let cpu = m?.cpuPct {
            VStack(spacing: 6) {
                miniBar(icon: "cpu", label: "CPU", pct: cpu, color: P.accent)
                if let mem = m?.memPct {
                    miniBar(icon: "memorychip", label: "内存", pct: mem, color: P.online.opacity(0.85))
                }
                if let rx = m?.netRxBps, rx > 0 {
                    HStack(spacing: 8) {
                        Image(systemName: "arrow.down.circle")
                            .font(.system(size: 10))
                            .foregroundStyle(P.faint)
                            .frame(width: 13)
                        Text("网络")
                            .font(.system(size: 11.5))
                            .foregroundStyle(.secondary)
                        Spacer(minLength: 8)
                        Text(formatRate(rx))
                            .font(.system(size: 11, weight: .medium).monospacedDigit())
                            .foregroundStyle(.secondary)
                    }
                    .padding(.horizontal, 11)
                    .padding(.top, 2)
                }
            }
            .padding(.horizontal, 11)
            .padding(.vertical, 8)
        } else {
            HStack(spacing: 8) {
                Image(systemName: "cpu")
                    .font(.system(size: 10))
                    .foregroundStyle(P.faint)
                    .frame(width: 13)
                Text("负载")
                    .font(.system(size: 11.5))
                    .foregroundStyle(.secondary)
                Spacer()
                Text("采样中…")
                    .font(.system(size: 10.5))
                    .foregroundStyle(.tertiary)
            }
            .padding(.horizontal, 11)
            .padding(.vertical, 8)
        }
    }

    private func miniBar(icon: String, label: String, pct: Double, color: Color) -> some View {
        HStack(spacing: 8) {
            Image(systemName: icon)
                .font(.system(size: 10))
                .foregroundStyle(P.faint)
                .frame(width: 13)
            Text(label)
                .font(.system(size: 11.5))
                .foregroundStyle(.secondary)
                .frame(width: 26, alignment: .leading)
            GeometryReader { geo in
                ZStack(alignment: .leading) {
                    Capsule().fill(Color.secondary.opacity(0.16))
                    Capsule()
                        .fill(color)
                        .frame(width: max(2, geo.size.width * CGFloat(min(100, pct) / 100)))
                }
            }
            .frame(height: 4)
            Text("\(Int(pct.rounded()))%")
                .font(.system(size: 10.5, weight: .medium).monospacedDigit())
                .foregroundStyle(.secondary)
                .frame(width: 30, alignment: .trailing)
        }
    }

    private func formatRate(_ bps: Int) -> String {
        let units = ["B/s", "KB/s", "MB/s", "GB/s"]
        var v = Double(bps)
        var i = 0
        while v >= 1024, i < units.count - 1 { v /= 1024; i += 1 }
        return String(format: v < 10 ? "%.1f %@" : "%.0f %@", v, units[i])
    }

    private var hairline: some View {
        Rectangle().fill(P.hair).frame(height: 1).padding(.leading, 32)
    }

    // ------------------------------------------------------------ manual

    private var manualSection: some View {
        VStack(alignment: .leading, spacing: 7) {
            HStack(spacing: 6) {
                Text("手动状态")
                    .font(.system(size: 10.5, weight: .medium))
                    .foregroundStyle(.secondary)

                if state.manualState != nil {
                    Text(manualStateLabel)
                        .font(.system(size: 9.5, weight: .medium))
                        .padding(.horizontal, 5)
                        .padding(.vertical, 1)
                        .background(Capsule().fill(P.accent.opacity(0.16)))
                        .foregroundStyle(P.accent)
                }

                Spacer()

                if state.manualState != nil {
                    Button("清除") { state.clearManual() }
                        .buttonStyle(.plain)
                        .font(.system(size: 10.5))
                        .foregroundStyle(.secondary)
                }
            }

            HStack(spacing: 5) {
                ForEach([("online", "在线", P.online),
                         ("away", "暂离", P.away),
                         ("offline", "勿扰", P.offline)], id: \.0) { key, label, color in
                    draftChip(key: key, label: label, color: color)
                }
            }

            HStack(spacing: 6) {
                TextField("备注，例如：开会中", text: $state.draftText)
                    .textFieldStyle(.plain)
                    .font(.system(size: 11.5))
                    .padding(.horizontal, 9)
                    .padding(.vertical, 5)
                    .background(RoundedRectangle(cornerRadius: 6).fill(P.card))
                    .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(P.hair, lineWidth: 1))
                    .onSubmit { state.commitManual() }

                Button {
                    state.commitManual()
                } label: {
                    Group {
                        if state.manualFeedback == .saving {
                            ProgressView().controlSize(.mini).scaleEffect(0.6)
                        } else {
                            Text("确定").font(.system(size: 11, weight: .medium))
                        }
                    }
                    .frame(width: 40, height: 24)
                }
                .buttonStyle(.borderedProminent)
                .tint(P.accent)
                .disabled(state.manualFeedback == .saving)
                .help("应用这个状态")
            }

            if let fb = state.manualFeedback {
                feedbackLine(fb)
                    .transition(.opacity)
            }
        }
    }

    @ViewBuilder
    private func feedbackLine(_ fb: AppState.ManualFeedback) -> some View {
        switch fb {
        case .saving:
            EmptyView()
        case .saved(let msg):
            Label(msg, systemImage: "checkmark.circle.fill")
                .font(.system(size: 10))
                .foregroundStyle(P.online)
        case .failed(let msg):
            Label(msg, systemImage: "exclamationmark.circle.fill")
                .font(.system(size: 10))
                .foregroundStyle(.red)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    /// The stored override, shown as a badge next to the section title.
    private var manualStateLabel: String {
        switch state.manualState {
        case "online": return "在线"
        case "away": return "暂离"
        case "offline": return "勿扰"
        default: return ""
        }
    }

    /// A chip edits the draft only; nothing reaches the server until 确定.
    private func draftChip(key: String, label: String, color: Color) -> some View {
        let active = state.draftState == key
        return Button {
            state.draftState = active ? nil : key
            state.manualFeedback = nil
        } label: {
            HStack(spacing: 4) {
                Circle().fill(active ? color : Color.secondary.opacity(0.35))
                    .frame(width: 5, height: 5)
                Text(label)
                    .font(.system(size: 11, weight: active ? .semibold : .regular))
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 5)
            .background(
                RoundedRectangle(cornerRadius: 7)
                    .fill(active ? color.opacity(0.16) : P.card)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 7)
                    .strokeBorder(active ? color.opacity(0.55) : P.hair, lineWidth: 1)
            )
            .foregroundStyle(active ? color : Color.primary.opacity(0.8))
        }
        .buttonStyle(.plain)
    }

    // ------------------------------------------------------------ footer

    @ViewBuilder
    private var footer: some View {
        if showSettings {
            settingsPanel
        } else {
            HStack(spacing: 8) {
                Button {
                    state.togglePause()
                } label: {
                    Label(state.paused ? "恢复上报" : "暂停上报",
                          systemImage: state.paused ? "play.fill" : "pause.fill")
                        .font(.system(size: 11.5, weight: .medium))
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 4)
                }
                .buttonStyle(.bordered)
                .tint(state.paused ? P.online : nil)

                Button {
                    NSApp.terminate(nil)
                } label: {
                    Image(systemName: "power")
                        .font(.system(size: 11))
                        .frame(width: 28, height: 26)
                }
                .buttonStyle(.bordered)
                .help("退出")
            }
        }
    }

    private var settingsPanel: some View {
        VStack(alignment: .leading, spacing: 10) {
            Toggle(isOn: Binding(
                get: { state.launchAtLogin },
                set: { state.setLaunchAtLogin($0) }
            )) {
                Text("登录时启动")
                    .font(.system(size: 11.5))
            }
            .toggleStyle(.switch)
            .controlSize(.mini)

            HStack(spacing: 8) {
                Image(systemName: "server.rack")
                    .font(.system(size: 10))
                    .foregroundStyle(P.faint)
                Text(serverHost)
                    .font(.system(size: 10.5, design: .monospaced))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .truncationMode(.middle)
                Spacer(minLength: 4)
                Button {
                    if let cfg = state.config, let u = URL(string: cfg.serverURL) {
                        NSWorkspace.shared.open(u)
                    }
                } label: {
                    Image(systemName: "arrow.up.right.square")
                        .font(.system(size: 10))
                }
                .buttonStyle(.plain)
                .foregroundStyle(P.accent)
                .help("打开状态页")
            }

            Rectangle().fill(P.hair).frame(height: 1)

            if confirmingUnpair {
                HStack(spacing: 6) {
                    Button("取消") { confirmingUnpair = false }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .font(.system(size: 11))
                        .frame(maxWidth: .infinity)
                    Button("确认解除") { state.unpair() }
                        .buttonStyle(.borderedProminent)
                        .tint(.red)
                        .controlSize(.small)
                        .font(.system(size: 11))
                        .frame(maxWidth: .infinity)
                }
            } else {
                Button {
                    confirmingUnpair = true
                } label: {
                    Label("解除配对", systemImage: "link.badge.plus")
                        .font(.system(size: 11))
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 2)
                }
                .buttonStyle(.plain)
                .foregroundStyle(.secondary)
            }
        }
        .padding(11)
        .background(
            RoundedRectangle(cornerRadius: 10)
                .fill(P.card)
                .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(P.hair, lineWidth: 1))
        )
        .transition(.opacity.combined(with: .move(edge: .bottom)))
    }

    private var serverHost: String {
        guard let cfg = state.config, let u = URL(string: cfg.serverURL) else { return "—" }
        return u.host ?? cfg.serverURL
    }

    // ------------------------------------------------------------ state

    private var statusColor: Color {
        if state.paused { return P.away }
        switch state.connection {
        case .ok:
            switch state.lastSnapshot?.state {
            case "online": return P.online
            case "away": return P.away
            default: return P.offline
            }
        case .failed: return .red
        case .unpaired: return P.offline
        case .connecting: return P.away
        }
    }

    private var stateText: String {
        guard let s = state.lastSnapshot else { return "—" }
        switch s.state {
        case "online": return "在线"
        case "away": return "暂离"
        default: return "离线"
        }
    }
}
