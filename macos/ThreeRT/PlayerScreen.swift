// The player: the page's view, its loading card until the first frame (behind the page's view, which stays clear until
// then, so a HUD the page lays out early shows over the card), and a card when it stops.
import AppKit
import SwiftUI

struct PlayerScreen: View {
    @EnvironmentObject var app: AppState
    @EnvironmentObject var library: Library
    @EnvironmentObject var settings: Preferences
    @ObservedObject private var state = Page.shared.state
    @ObservedObject private var local = LocalProjects.shared

    var body: some View {
        ZStack {
            Color.black
            if !state.drawn && state.failure == nil { LoadingCard(name: name, cover: library.covers[id] ?? local.covers[id], state: state).transition(.opacity) }
            if let view = app.playerView { PageHost(view: view) }
            if let failure = state.failure { stopped(failure) }
            rays
            if let failure = local.failures[id] {
                BuildFailure(title: "The last change does not build. The game goes on as it was", text: failure).frame(maxWidth: 720).padding(20)
                    .frame(maxHeight: .infinity, alignment: .bottom)
            }
        }
        .animation(.easeOut(duration: 0.25), value: state.drawn)
        .sheet(isPresented: $state.reportShown) {
            if let id = Reports.shared.current { ReportSheet(id: id) }
        }
    }

    /// The ray tracing switch's notice (top centre, after a change) and explainer (under the bar's pill, while it is
    /// hovered), over the picture.
    @ViewBuilder private var rays: some View {
        if let notice = state.rayNotice {
            RayNoticeView(notice: notice).padding(.top, 14)
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
                .transition(.opacity.combined(with: .offset(y: -6)))
        }
        if state.rayExplainer, state.failure == nil, let rays = state.raySwitch(preference: settings.rayTracing) {
            RayExplainer(state: rays, shortcut: "⌘T").padding(.top, 10).padding(.trailing, 14)
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topTrailing)
                .allowsHitTesting(false)
                .transition(.opacity)
        }
    }

    private var name: String { library.titles.first { $0.id == id }?.name ?? library.project(id)?.name ?? local.project(id)?.name ?? "" }

    private var id: String { if case .player(let id) = app.screen { return id } else { return "" } }


    private func stopped(_ failure: String) -> some View {
        VStack(spacing: 12) {
            Text("The game stopped").font(.title).foregroundStyle(Ink.faultText)
            Text(failure).font(.mono(12)).foregroundStyle(Ink.bone2).multilineTextAlignment(.center).textSelection(.enabled).lineLimit(8)
            HStack {
                Button("Back to Library") { app.stop() }.buttonStyle(InkButtonStyle(kind: .ghost))
                Button("Report…") { state.reportShown = true }.buttonStyle(InkButtonStyle(kind: .secondary))
                Button("Try Again") { app.play(id) }.buttonStyle(InkButtonStyle(kind: .primary))
            }
            .padding(.top, 6)
        }
        .padding(24).frame(maxWidth: 600).raised()
    }
}

/// The page's AppKit view in SwiftUI.
struct PageHost: NSViewRepresentable {
    let view: PlayerView
    func makeNSView(context: Context) -> NSView {
        let box = NSView()
        box.wantsLayer = true
        view.frame = box.bounds
        view.autoresizingMask = [.width, .height]
        box.addSubview(view)
        return box
    }
    func updateNSView(_ box: NSView, context: Context) {
        if view.superview !== box {
            box.subviews.forEach { $0.removeFromSuperview() }
            view.frame = box.bounds
            view.autoresizingMask = [.width, .height]
            box.addSubview(view)
        }
        DispatchQueue.main.async { box.window?.makeFirstResponder(view.game) }
    }
}

/// A report in a sheet over the window it was opened from.
struct ReportSheet: View {
    let id: Int64
    @Environment(\.dismiss) private var dismiss
    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text("Compatibility Report").font(.title).foregroundStyle(Ink.bone)
                Spacer()
                Button("Done") { dismiss() }.buttonStyle(InkButtonStyle(kind: .ghost, inset: true)).keyboardShortcut(.cancelAction)
            }
            .padding(.leading, 20).padding(.trailing, 12).frame(height: 44)
            Rectangle().fill(Ink.hairline).frame(height: 1)
            ReportView(id: id)
        }
        .background(Ink.bg)
        .background(QuitsUnderSheet())
        .frame(width: 620, height: 640)
        .preferredColorScheme(.dark)
    }
}

/// AppKit refuses ⌘Q while a sheet is up. Nothing in a report is lost by quitting.
private struct QuitsUnderSheet: NSViewRepresentable {
    final class Probe: NSView {
        override func viewDidMoveToWindow() { window?.preventsApplicationTerminationWhenModal = false }
    }
    func makeNSView(context: Context) -> NSView { Probe() }
    func updateNSView(_ v: NSView, context: Context) {}
}

struct SettingsView: View {
    @EnvironmentObject var library: Library
    @EnvironmentObject var settings: Preferences
    @EnvironmentObject var updates: Updates
    @ObservedObject private var reports = Reports.shared
    @State private var cache: Int64 = 0
    @State private var opened: Report?

    var body: some View {
        Form {
            Section("Graphics") {
                Picker("Resolution", selection: $settings.resolutionCap) {
                    ForEach(Preferences.caps, id: \.0) { Text($0.1).tag($0.0) }
                }
                Text("The most pixels a game draws at (its height); the window scales the picture to fit.")
                    .font(.caption).foregroundStyle(.secondary)
                // docs/RAY-TRACING-SWITCH.md: the default for every hybrid project; a running one follows it.
                Toggle(isOn: Binding(get: { settings.rayTracing }, set: { Page.shared.setRayTracing($0) })) {
                    Text(RayWords.name)
                }
                .tint(Ink.tungsten)
                RaySettingText().font(.caption).foregroundStyle(.secondary)
            }
            Section {
                Toggle("Meshy Land games", isOn: $settings.meshyLand)
                Text("Shows a Meshy Land section in the library: three.js games published on meshy.land that ThreeRT has checked. They play from meshy.land. Off, the library has EdinburghRT and the GitHub projects you add.")
                    .font(.caption).foregroundStyle(.secondary)
            } header: { Text("Library") }
            Section("Downloads") {
                LabeledContent("Packages and game files", value: bytes(cache))
                Button("Clear Downloads") { library.clearCache(); cache = library.cacheSize() }
            }
            Section("Reports") {
                Text("How each project you opened matched this Mac, for when something looks wrong. The last \(Reports.kept) are kept on this Mac and never sent: copy or save one to share it.")
                    .font(.caption).foregroundStyle(.secondary)
                ForEach(reports.list) { report in
                    Button { opened = report } label: { ReportRow(report: report, running: reports.current == report.id) }.buttonStyle(.plain)
                }
                if !reports.list.isEmpty { Button("Clear Reports") { reports.removeAll() } }
            }
            if updates.enabled {
                Section("Updates") {
                    Toggle("Check for updates automatically", isOn: $updates.automaticChecks)
                    Toggle("Download updates automatically", isOn: $updates.automaticDownloads)
                    LabeledContent("Version \(Bundle.main.shortVersion)") { Button("Check Now") { updates.check() }.disabled(!updates.canCheck) }
                }
            }
        }
        .formStyle(.grouped)
        .frame(width: 520)
        .onAppear { cache = library.cacheSize() }
        .sheet(item: $opened) { ReportSheet(id: $0.id) }
    }
}
