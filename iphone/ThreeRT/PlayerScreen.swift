// The player, held sideways: the page's view (16:9, full height), a back button and the ray tracing switch in the
// bars beside it (over the picture's top corners when there are none), the loading card until the first frame (behind
// the page's view, which stays clear until then, so a HUD the page lays out early shows over it), and a card when it
// stops. The switch follows docs/RAY-TRACING-SWITCH.md (macos/ThreeRT/RayTracing.swift).
import SwiftUI
import UIKit

struct PlayerScreen: View {
    @EnvironmentObject var app: AppState
    @EnvironmentObject var library: Library
    @EnvironmentObject var settings: Preferences
    @ObservedObject private var state = Page.shared.state

    var body: some View {
        GeometryReader { geo in
            let size = geo.size
            let boxWidth = min(size.width, size.height * 16 / 9)
            let bar = (size.width - boxWidth) / 2
            ZStack {
                Color.black
                if !state.drawn && state.failure == nil { LoadingCard(name: name, cover: library.covers[id], state: state).transition(.opacity) }
                if let view = app.playerView { PageHost(view: view) }
                if let failure = state.failure { stopped(failure) }
                controls(bar: bar, size: size)
                if Preferences.shared.diagnostics, !state.diagnostics.isEmpty { diagnostics(bar: bar) }
                rays(bar: bar)
            }
        }
        .ignoresSafeArea()
        .statusBarHidden(true)
        .persistentSystemOverlays(.hidden)
        .defersSystemGestures(on: .all)
        .animation(.easeOut(duration: 0.25), value: state.drawn)
        .sheet(isPresented: $state.reportShown) {
            if let id = Reports.shared.current { ReportSheet(id: id) }
        }
    }

    /// Settings → Diagnostics: what the page reports, at the picture's bottom left, for a screenshot.
    private func diagnostics(bar: CGFloat) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            ForEach(Array(state.diagnostics.enumerated()), id: \.offset) { Text($0.element) }
        }
        .font(.system(size: 10, weight: .medium, design: .monospaced))
        .foregroundStyle(.white)
        .padding(8)
        .background(.black.opacity(0.72), in: RoundedRectangle(cornerRadius: 8))
        .frame(maxWidth: 520, alignment: .leading)
        .padding(.leading, bar + 10)
        .padding(.bottom, 10)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottomLeading)
        .allowsHitTesting(false)
    }

    private var id: String { if case .player(let id) = app.screen { return id } else { return "" } }
    private var name: String { library.titles.first { $0.id == id }?.name ?? library.project(id)?.name ?? "" }

    /// Bars at least this wide hold the controls (iPhones held sideways: 75–87 pt); narrower, they go over the picture.
    private static let barWidth: CGFloat = 66

    /// Back, and the ray tracing pill for a hybrid project (shown the whole time it plays): in the bars beside the
    /// picture when they are wide enough, else over the picture's top corners.
    @ViewBuilder private func controls(bar: CGFloat, size: CGSize) -> some View {
        let inBars = bar >= Self.barWidth
        let x = inBars ? bar / 2 : 34
        let y: CGFloat = inBars ? 64 : 34
        RoundButton(symbol: "chevron.left", label: "Back to Library") { app.stop() }
            .position(x: x, y: y)
        // Settings → Diagnostics: the report while the game runs. Without it, Settings has the report afterwards.
        if settings.diagnostics {
            RoundButton(symbol: "checklist", label: "Compatibility Report") { state.reportShown = true }
                .position(x: x, y: y + 56)
        }
        if let rays = state.raySwitch(preference: settings.rayTracing) {
            if inBars {
                PhoneRayPill(state: rays, layout: .sideBar).position(x: size.width - x, y: y)
            } else {
                PhoneRayPill(state: rays, layout: .overPicture)
                    .padding(.trailing, 8).padding(.top, 12)
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topTrailing)
            }
        }
    }

    /// The switch's notice (the picture's top centre, after a change) and its explainer (a long press on the pill, or a
    /// tap where it can't switch), beside the pill.
    @ViewBuilder private func rays(bar: CGFloat) -> some View {
        if let notice = state.rayNotice {
            RayNoticeView(notice: notice).padding(.top, 12).padding(.horizontal, bar + 60)
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
                .transition(.opacity.combined(with: .offset(y: -6)))
        }
        if state.rayExplainer, state.failure == nil, let rays = state.raySwitch(preference: settings.rayTracing) {
            let inBars = bar >= Self.barWidth
            RayExplainer(state: rays)
                .onTapGesture { withAnimation(.easeOut(duration: 0.15)) { state.rayExplainer = false } }
                .padding(.trailing, inBars ? bar + 8 : 8).padding(.top, inBars ? 40 : 56)
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topTrailing)
                .transition(.opacity.combined(with: .scale(scale: 0.96, anchor: .topTrailing)))
        }
    }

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
        .padding(24).frame(maxWidth: 560).raised()
        .padding(40)
    }
}

/// A session's report in a sheet over the player.
struct ReportSheet: View {
    let id: Int64
    @Environment(\.dismiss) private var dismiss
    var body: some View {
        NavigationStack {
            ReportView(id: id)
                .navigationTitle("Compatibility Report").navigationBarTitleDisplayMode(.inline)
                .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        }
        .preferredColorScheme(.dark)
        .presentationBackground(Ink.bg)
    }
}

/// A 40 round control over the game: ink, a hairline, the symbol in bone (tungsten when `lit`).
struct RoundButton: View {
    let symbol: String
    let label: String
    var lit = false
    let action: () -> Void
    var body: some View {
        Button(action: action) {
            Image(systemName: symbol).font(.system(size: 15, weight: .semibold))
                .foregroundStyle(lit ? Ink.tungsten : Ink.bone)
                .frame(width: 40, height: 40)
                .background(Circle().fill(Color(hex: 0x060709, alpha: 0.72)))
                .overlay(Circle().strokeBorder(lit ? Ink.tungsten.opacity(0.45) : Ink.line))
                .shadow(color: lit ? Ink.tungsten.opacity(0.5) : .clear, radius: 6)
                .frame(width: 52, height: 52)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
    }
}

/// The ray tracing pill on a phone: a tap switches; a long press (or a tap where it can't switch) brings up the
/// explainer, which a tap on it or six seconds put away. Its hit target is at least 44 pt.
struct PhoneRayPill: View {
    let state: RaySwitch
    let layout: RayPillFace.Layout
    @ObservedObject private var player = Page.shared.state
    @State private var hide: DispatchWorkItem?

    var body: some View {
        RayPillFace(state: state, layout: layout)
            .frame(minWidth: 44, minHeight: 44)
            .contentShape(Rectangle())
            .onTapGesture {
                if state.toggles {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    player.rayExplainer = false
                    Page.shared.setRayTracing(!state.lit)
                } else {
                    explain(!player.rayExplainer)
                }
            }
            .onLongPressGesture(minimumDuration: 0.4) {
                UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                explain(true)
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(state.spoken)
            .accessibilityAddTraits(.isButton)
            .accessibilityHint(state.toggles ? "Turns ray tracing \(state.lit ? "off" : "on")" : state.reason ?? "")
            .accessibilityAction(named: "Explain") { explain(true) }
    }

    private func explain(_ on: Bool) {
        hide?.cancel()
        withAnimation(.easeOut(duration: 0.18)) { player.rayExplainer = on }
        guard on else { return }
        let later = DispatchWorkItem { withAnimation(.easeIn(duration: 0.2)) { player.rayExplainer = false } }
        hide = later
        DispatchQueue.main.asyncAfter(deadline: .now() + 6, execute: later)
    }
}
