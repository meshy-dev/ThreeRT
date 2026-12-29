// The ray tracing switch (docs/RAY-TRACING-SWITCH.md): one state with six cases, the same words, the same rules on every
// client. Shared by ThreeRT for macOS and for iPhone (iphone/): the state, the device's capability, the lock records,
// and the pieces both apps draw (the lamp, the pill, the explainer, the notice). Each app places them: macOS at the
// bar's right end (App.swift), iPhone in the side bar or the top-right corner (iphone/ThreeRT/PlayerScreen.swift).
//
//   page → shell   {type:"rayTracing", enabled, available, reason?} after every change and once after the first frame
//   shell → page   {type:"rayTracing", enabled}
import Foundation
import Metal
import SwiftUI

/// What the switch shows for the open title; nil when it is not a hybrid project (no switch at all).
enum RaySwitch: Equatable {
    /// Before the page's first report: the preference, dimmed.
    case waiting(Bool)
    case on, off
    /// Asked, not yet in the picture (the page rebuilds its pipelines: up to a second or two). Not switchable.
    case switching(to: Bool)
    /// The GPU has no ray queries: the project is drawn raster.
    case noHardware
    /// This project can't draw raster on this GPU (RayLocks): tracing stays on.
    case lockedOn

    var lit: Bool {
        switch self {
        case .on, .lockedOn: true
        case .waiting(let on), .switching(let on): on
        case .off, .noHardware: false
        }
    }
    /// One click or tap turns it over (before the first report it changes the preference the page opens with).
    var toggles: Bool {
        switch self {
        case .on, .off, .waiting: true
        case .switching, .noHardware, .lockedOn: false
        }
    }
    var compact: String { self == .noHardware ? "Raster" : lit ? "RT On" : "RT Off" }
    var dimmed: Bool { if case .waiting = self { true } else { false } }
    var pulsing: Bool { if case .switching = self { true } else { false } }
    /// Why it can't be switched.
    var reason: String? {
        switch self {
        case .noHardware: RayWords.noHardware
        case .lockedOn: RayWords.locked
        default: nil
        }
    }
    /// For the test hooks' state file (Hooks.swift).
    var name: String {
        switch self {
        case .waiting(let on): on ? "waiting-on" : "waiting-off"
        case .on: "on"
        case .off: "off"
        case .switching(let on): on ? "switching-on" : "switching-off"
        case .noHardware: "no-hardware"
        case .lockedOn: "locked-on"
        }
    }
    /// For VoiceOver and the explainer's heading.
    var spoken: String {
        switch self {
        case .waiting(let on): on ? "Ray tracing on when the project starts" : "Ray tracing off when the project starts"
        case .on: "Ray tracing on"
        case .off: "Ray tracing off"
        case .switching(let on): on ? "Turning ray tracing on" : "Turning ray tracing off"
        case .noHardware: "Drawn raster"
        case .lockedOn: "Ray tracing on, locked"
        }
    }
}

/// The words (docs/RAY-TRACING-SWITCH.md § Words).
enum RayWords {
    static let name = "Ray tracing"
    static let setting = "Traced shadows, reflections and bounce light in projects that support it. Off draws them the ordinary way: faster, flatter."
    static let explainer = "Ray tracing on: shadows, reflections and bounce light are traced by the GPU. Off: the same scene drawn the ordinary way, faster and flatter."
    static let noHardware = "This GPU has no ray tracing hardware, so this project is drawn raster."
    static let locked = "This GPU can't draw this project without ray tracing."
    static func capability(gpu: String, traces: Bool) -> String {
        traces ? "This GPU traces rays (\(gpu.isEmpty ? "its name unknown" : gpu))" : "This GPU has no ray tracing hardware: projects draw raster."
    }
}

/// The line over the picture after a change: 1.5 s (the lock's longer, it is read once).
enum RayNotice: Equatable {
    case on, off, locked
    var text: String {
        switch self {
        case .on: "Ray tracing on"
        case .off: "Ray tracing off · drawn raster"
        case .locked: "This GPU can't draw this project without ray tracing, so it stays on."
        }
    }
    var lit: Bool { self != .off }
    var seconds: Double { self == .locked ? 4 : 1.5 }
}

// ---------------------------------------------------------------------------------------------- the state

/// On the main thread, as the rest of PlayerState.
extension PlayerState {
    /// The switch for the open title, with the device's preference for before the first report.
    func raySwitch(preference: Bool) -> RaySwitch? {
        guard hybrid else { return nil }
        if rayLocked { return .lockedOn }
        if let asked = rayAsked { return .switching(to: asked) }
        guard rayReported else { return .waiting(preference) }
        return rayTracingAvailable ? (rayTracing == true ? .on : .off) : .noHardware
    }

    /// A title opens: nothing reported yet.
    func rayOpen(hybrid: Bool, locked: Bool) {
        self.hybrid = hybrid
        rayReported = false
        rayTracing = nil
        rayTracingAvailable = false
        rayReason = nil
        rayAsked = nil
        rayAnswered = false
        rayAskToken += 1
        rayLocked = hybrid && locked
        rayAnnounceLock = false
        rayNotice = nil
        rayExplainer = false
    }

    /// The page's report. Only one that has what the switch asked for answers it: an earlier report still on its way
    /// (the first frame's, say) must not settle a newer switch. A change nobody asked for (the page's own) shows the
    /// notice too.
    func rayReport(enabled: Bool, available: Bool, reason: String?) {
        let before = rayReported && rayTracingAvailable ? rayTracing : nil
        rayReported = true
        rayTracingAvailable = available
        rayTracing = available ? enabled : nil
        rayReason = available ? nil : (reason ?? "hardware")
        if let asked = rayAsked {
            if !available || enabled == asked { rayAnswered = true }
        } else if let before, available, before != enabled {
            notice(enabled ? .on : .off)
        }
        // Over the picture: the first frame's report, not the HUD's earlier one.
        if rayAnnounceLock, drawn {
            rayAnnounceLock = false
            notice(.locked)
        }
    }

    /// The switch was used while the page runs: the lamp pulses until a frame after the page's answer reaches the
    /// screen (the answer comes at once; the rebuilt pipelines take the next frame), or for 8 s at most.
    func rayAsk(_ on: Bool) {
        rayAsked = on
        rayAnswered = false
        rayAskToken += 1
        let token = rayAskToken
        DispatchQueue.main.asyncAfter(deadline: .now() + 8) { [weak self] in
            guard let self, self.rayAskToken == token, self.rayAsked != nil else { return }
            self.raySettle()
        }
    }

    /// A frame reached the screen after a report.
    func rayFrame() {
        guard rayAsked != nil, rayAnswered else { return }
        raySettle()
    }

    private func raySettle() {
        rayAsked = nil
        rayAnswered = false
        if rayReported, rayTracingAvailable, let on = rayTracing { notice(on ? .on : .off) }
    }

    func notice(_ n: RayNotice) {
        rayNoticeToken += 1
        let token = rayNoticeToken
        withAnimation(.easeOut(duration: 0.18)) { rayNotice = n }
        DispatchQueue.main.asyncAfter(deadline: .now() + n.seconds) { [weak self] in
            guard let self, self.rayNoticeToken == token else { return }
            withAnimation(.easeIn(duration: 0.3)) { self.rayNotice = nil }
        }
    }
}

/// What this device's GPU can do, for Settings' capability line: from the adapter (Metal's default device, the one the
/// page opens) until a page says what its WebGPU device opened with (RayDevice.probe).
final class RayDevice: ObservableObject {
    static let shared = RayDevice()
    @Published private(set) var gpu: String
    @Published private(set) var traces: Bool

    private init() {
        let device = MTLCreateSystemDefaultDevice()
        gpu = device?.name ?? ""
        traces = device.map(RayDevice.rayQueries) ?? false
    }

    /// wgpu's own test for ray queries on Metal (renderer/third_party/wgpu-hal/src/metal/adapter.rs): residency sets
    /// (macOS 15, iOS 18) and an Apple6 GPU or later, or one that traces rays from render pipelines.
    private static func rayQueries(_ d: MTLDevice) -> Bool {
        guard #available(macOS 15, iOS 18, *) else { return false }
        return d.supportsFamily(.apple6) || (d.supportsRaytracing && d.supportsRaytracingFromRender)
    }

    /// Whether it has units of its own for rays (A17 Pro, M3 and later).
    static let hardware = MTLCreateSystemDefaultDevice()?.supportsFamily(.apple9) ?? false

    /// The page's answer to the probe.
    func report(gpu name: String, rayQueries: Bool) {
        if !name.isEmpty, gpu != name { gpu = name }
        if traces != rayQueries { traces = rayQueries }
    }

    var line: String { RayWords.capability(gpu: gpu, traces: traces) }

    /// Evaluated in the page right after it starts: the WebGPU adapter's name and whether the device has ray queries
    /// (webgpu/src/js.rs installs createRayScene only then), as {type:"gpu", name, rayQueries}.
    static let probe = """
        (()=>{try{const g=globalThis.__native&&globalThis.__native.gpu;let name='';try{name=JSON.parse(g&&g.info?g.info():'null')?.info?.device??'';}catch(e){}\
        globalThis.__androidPost(JSON.stringify({type:'gpu',name,rayQueries:!!g&&typeof g.createRayScene==='function'}));}catch(e){}})();
        """
}

/// The lock (docs/RAY-TRACING-SWITCH.md § Rules): a project that lost the device, or failed to build its raster
/// pipelines, with tracing off on this GPU opens traced and its switch stays on. `rasterBroken` = {version, projects:
/// {id: adapter name}}; a new client version starts with none (a fixed driver or engine gets another try). A test run
/// (THREERT_DATA) keeps its records in memory.
enum RayLocks {
    private static let key = "rasterBroken"
    private static var version: String { Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "" }
    private static var session: [String: String] = [:]

    private static var records: [String: String] {
        guard Preferences.saves else { return session }
        guard let d = UserDefaults.standard.dictionary(forKey: key), d["version"] as? String == version else { return [:] }
        return d["projects"] as? [String: String] ?? [:]
    }

    static func locked(_ id: String, gpu: String) -> Bool { !gpu.isEmpty && records[id] == gpu }

    static func record(_ id: String, gpu: String) {
        var r = records
        r[id] = gpu
        if Preferences.saves { UserDefaults.standard.set(["version": version, "projects": r], forKey: key) } else { session = r }
    }

    /// A failure that drawing raster can cause: the device lost, or a pipeline or shader that didn't build.
    static func rasterFault(_ reason: String) -> Bool {
        reason.range(of: #"device (was |is )?lost|lost the device|devicelost|pipeline|shader|wgsl|naga"#, options: [.regularExpression, .caseInsensitive]) != nil
    }
}

// ---------------------------------------------------------------------------------------------- the pieces

/// The lamp: tungsten and glowing when the light is traced, dark when not; it eases between them, and breathes while
/// the page switches.
struct RayLamp: View {
    let lit: Bool
    var pulsing = false
    var size: CGFloat = 7
    @State private var breath = false

    var body: some View {
        // Switching, it breathes in tungsten whichever way it goes: the light is being worked on.
        Circle()
            .fill(lit || pulsing ? Ink.tungsten : Ink.faint)
            .frame(width: size, height: size)
            .shadow(color: Ink.tungsten.opacity(lit || pulsing ? 0.85 : 0), radius: size * 0.6)
            .opacity(pulsing ? (breath ? 0.2 : 1) : 1)
            // Lit at once when it starts switching (the Mac's main thread is about to be held; see RayPillFace).
            .animation(pulsing ? nil : .easeInOut(duration: 0.35), value: lit)
            .onChange(of: pulsing, initial: true) { _, on in
                if on { withAnimation(.easeInOut(duration: 0.5).repeatForever(autoreverses: true)) { breath = true } }
                else { withAnimation(.easeOut(duration: 0.2)) { breath = false } }
            }
    }
}

/// The pill's face: the lamp and `RT On` / `RT Off` / `Raster` (with ⓘ), a lock when it is held on.
///   - bar: one of the Mac's bar controls, 28 tall, inset corners.
///   - overPicture: a 32 tall capsule on dark ink over a phone's picture, beside the round back button.
///   - sideBar: in a phone's side bar (75–87 pt wide on current iPhones held sideways): the lamp over the words, 56 wide.
struct RayPillFace: View {
    enum Layout { case bar, overPicture, sideBar }
    let state: RaySwitch
    var layout: Layout = .bar
    var hover = false

    var body: some View {
        let lit = state.lit && state != .noHardware
        let shape = RoundedRectangle(cornerRadius: layout == .bar ? Radius.inset : layout == .sideBar ? 14 : 16)
        Group {
            if layout == .sideBar {
                VStack(spacing: 5) { mark(lit); label(lit) }
                    .frame(width: 56, height: 50)
            } else {
                HStack(spacing: 6) { mark(lit); label(lit) }
                    .padding(.horizontal, layout == .bar ? 10 : 11)
                    .frame(height: layout == .bar ? 28 : 32)
            }
        }
        .foregroundStyle(state == .noHardware ? Ink.mute : lit ? Ink.filament : Ink.bone2)
        .background {
            ZStack {
                if layout != .bar { shape.fill(Color(hex: 0x060709, alpha: 0.72)) }
                shape.fill(state == .noHardware ? Ink.bone.opacity(0.03) : lit ? Ink.tungsten.opacity(hover ? 0.18 : 0.11) : Ink.bone.opacity(hover ? 0.08 : 0.04))
            }
        }
        .overlay(shape.strokeBorder(lit ? Ink.tungsten.opacity(0.35) : Ink.line))
        .shadow(color: layout != .bar && lit ? Ink.tungsten.opacity(0.3) : .clear, radius: 6)
        .opacity(state.dimmed ? 0.55 : 1)
        // Into switching at once: SwiftUI animates on the main thread, which the rebuilding frame holds on the Mac, so an
        // eased change would stay at its first step until the switch is over.
        .animation(state.pulsing ? nil : .easeInOut(duration: 0.3), value: state)
        .animation(.easeOut(duration: 0.15), value: hover)
        .contentShape(Rectangle())
    }

    @ViewBuilder private func mark(_ lit: Bool) -> some View {
        HStack(spacing: 4) {
            if state == .noHardware {
                Image(systemName: "info.circle").font(.system(size: 11, weight: .semibold))
            } else {
                RayLamp(lit: lit, pulsing: state.pulsing)
            }
            if state == .lockedOn { Image(systemName: "lock.fill").font(.system(size: 9, weight: .semibold)).foregroundStyle(Ink.tungsten.opacity(0.8)) }
        }
    }

    private func label(_ lit: Bool) -> some View {
        Text(state.compact).font(.geist(13, bold: lit)).fixedSize()
    }
}

/// The explainer: what the switch does, and why it can't be switched when it can't.
struct RayExplainer: View {
    let state: RaySwitch
    /// The shortcut, on a desktop.
    var shortcut: String? = nil

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                RayLamp(lit: state.lit && state != .noHardware, pulsing: state.pulsing)
                Text(RayWords.name).font(.title).foregroundStyle(Ink.bone)
                Spacer(minLength: 8)
                if let shortcut, state.toggles { Text(shortcut).font(.mono(11)).foregroundStyle(Ink.mute) }
            }
            if let reason = state.reason {
                Text(reason).font(.caption).foregroundStyle(state == .noHardware ? Ink.bone2 : Ink.filament)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Text(RayWords.explainer).font(.caption).foregroundStyle(Ink.mute).fixedSize(horizontal: false, vertical: true)
        }
        .padding(14)
        .frame(width: 280, alignment: .leading)
        .raised(Radius.control, lit: true)
        .shadow(color: .black.opacity(0.5), radius: 16, y: 6)
        .accessibilityElement(children: .combine)
    }
}

/// The notice over the picture's top centre after a change.
struct RayNoticeView: View {
    let notice: RayNotice
    var body: some View {
        HStack(spacing: 8) {
            RayLamp(lit: notice.lit)
            Text(notice.text).font(.geist(13, bold: true)).foregroundStyle(notice.lit ? Ink.filament : Ink.bone)
                .lineLimit(2).multilineTextAlignment(.center)
        }
        .padding(.horizontal, 14)
        .frame(minHeight: 34)
        .background(Capsule().fill(Color(hex: 0x060709, alpha: 0.82)))
        .overlay(Capsule().strokeBorder(notice.lit ? Ink.tungsten.opacity(0.3) : Ink.line))
        .frame(maxWidth: 520)
        .allowsHitTesting(false)
        .accessibilityAddTraits(.isStaticText)
    }
}

/// Settings › Graphics › Ray tracing, as both apps word it: the switch, what it does, and what this device's GPU can do.
struct RaySettingText: View {
    @ObservedObject var device = RayDevice.shared
    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(RayWords.setting)
            HStack(spacing: 6) {
                RayLamp(lit: device.traces, size: 6)
                Text(device.line)
            }
        }
    }
}
