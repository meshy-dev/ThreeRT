// What the client shows of the projects on this Mac (Local.swift): their place in the library, a project's page, what is
// being done for one, and why it does not build.
import AppKit
import SwiftUI

struct LocalSection: View {
    let columns: [GridItem]
    @ObservedObject private var local = LocalProjects.shared

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            SectionHead(title: "On this Mac", note: "Projects you work on. Save a file while one plays, and it starts again with the change")
            LazyVGrid(columns: columns, spacing: 20) {
                ForEach(local.projects) { p in
                    Card(id: p.id, name: p.name, line: p.path, badge: p.problem != nil ? "Can't open" : p.renderer == "hybrid" ? "Ray traced" : nil,
                         cover: local.covers[p.id], lit: p.problem == nil && p.renderer == "hybrid", dim: p.problem != nil)
                }
                AddCard(symbol: "plus", title: "New project", note: "A three.js scene to start from") { local.askNew() }
                AddCard(symbol: "folder", title: "Open a project", note: "A folder with a threert.json") { local.askOpen() }
            }
        }
    }
}

struct LocalDetail: View {
    let project: LocalProject
    @EnvironmentObject var app: AppState
    @ObservedObject private var local = LocalProjects.shared
    @ObservedObject private var device = InputDevice.shared

    var body: some View {
        let admission = device.admit(project.input?.json)
        GeometryReader { geo in
            let width = max(320, min(1080, geo.size.width - 56))
            ScrollView {
                VStack(alignment: .leading, spacing: 24) {
                    if let cover = local.covers[project.id] {
                        Cover(image: cover).aspectRatio(16 / 9, contentMode: .fit)
                            .frame(maxHeight: 520)
                            .clipShape(RoundedRectangle(cornerRadius: Radius.card))
                            .overlay(RoundedRectangle(cornerRadius: Radius.card).strokeBorder(Ink.hairline))
                    }
                    HStack(alignment: .top, spacing: 32) {
                        VStack(alignment: .leading, spacing: 12) {
                            Text(project.name).font(.geist(34, bold: true)).foregroundStyle(Ink.bone).tracking(-0.8)
                            Text(project.path).font(.mono(12)).foregroundStyle(Ink.mute).textSelection(.enabled)
                            if !project.summary.isEmpty {
                                Text(project.summary).font(.geist(15)).foregroundStyle(Ink.bone2).lineSpacing(4).frame(maxWidth: 620, alignment: .leading)
                            }
                            if let problem = project.problem {
                                Notice(symbol: "exclamationmark.triangle", text: problem, tone: .warn).frame(maxWidth: 620)
                            } else if let failure = local.failures[project.id] {
                                BuildFailure(title: "It did not start", text: failure).frame(maxWidth: 620)
                            } else {
                                Notice(symbol: "arrow.clockwise", text: "Play builds the project from this folder. Save a file while it plays, in any editor or with a coding agent, and it starts again with the change.", tone: .plain)
                                    .frame(maxWidth: 620)
                            }
                            if !admission.detail.isEmpty {
                                Notice(symbol: admission.ok ? "gamecontroller" : "hand.raised", text: admission.detail, tone: admission.ok ? .plain : .warn).frame(maxWidth: 620)
                            }
                        }
                        Spacer(minLength: 0)
                        VStack(alignment: .leading, spacing: 10) {
                            Button { app.play(project.id) } label: { Label("Play", systemImage: "play.fill") }.buttonStyle(InkButtonStyle(kind: .primary, wide: true))
                                .disabled(project.problem != nil || !admission.ok || local.work != nil)
                            if project.problem == nil {
                                Button { NSWorkspace.shared.activateFileViewerSelecting([project.folder]) } label: { Label("Show in Finder", systemImage: "folder") }
                                    .buttonStyle(InkButtonStyle(kind: .secondary, wide: true))
                                Button(action: terminal) { Label("Open in Terminal", systemImage: "terminal") }.buttonStyle(InkButtonStyle(kind: .secondary, wide: true))
                                Facts(rows: [("Renderer", project.renderer == "hybrid" ? "Hybrid ray tracing" : "three.js WebGPU"), ("Controls", InputModel.ways(project.input?.json)), ("Version", project.version ?? "–")])
                            }
                            Button("Remove from library") { local.remove(project); app.screen = .library }.buttonStyle(InkButtonStyle(kind: .ghost, inset: true))
                                .help("The folder stays as it is")
                        }
                        .frame(width: 280)
                    }
                }
                .frame(width: width)
                .padding(.top, 28).padding(.bottom, 56)
                .frame(maxWidth: .infinity)
            }
        }
        .onAppear { local.reload() }
    }

    private func terminal() {
        guard let terminal = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.apple.Terminal") else { return }
        NSWorkspace.shared.open([project.folder], withApplicationAt: terminal, configuration: NSWorkspace.OpenConfiguration())
    }
}

/// What is being done before a project can be seen.
struct LocalWork: View {
    @ObservedObject private var local = LocalProjects.shared

    var body: some View {
        if let work = local.work {
            HStack(spacing: 12) {
                if let p = work.progress {
                    ProgressView(value: Double(min(p.done, p.total)), total: Double(max(p.total, 1))).progressViewStyle(.linear).tint(Ink.tungsten).frame(width: 120)
                } else {
                    ProgressView().controlSize(.small).tint(Ink.bone2)
                }
                Text(work.label).font(.caption).foregroundStyle(Ink.bone2).lineLimit(1)
                if let p = work.progress { Text("\(bytes(p.done)) of \(bytes(p.total))").font(.mono(11)).foregroundStyle(Ink.mute).fixedSize() }
                Button("Cancel") { local.stop() }.buttonStyle(InkButtonStyle(kind: .ghost, inset: true))
            }
            .padding(.leading, 14).padding(.trailing, 4).frame(height: 40)
            .raised(Radius.control)
        }
    }
}

/// What the build said. It has the file and the line, which one wants to copy.
struct BuildFailure: View {
    let title: String
    let text: String

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Label(title, systemImage: "exclamationmark.triangle").font(.caption).foregroundStyle(Ink.faultText)
            Text(text).font(.mono(12)).foregroundStyle(Ink.bone2).textSelection(.enabled).lineLimit(10).frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(12)
        .background(RoundedRectangle(cornerRadius: Radius.control).fill(Ink.bg.opacity(0.9)))
        .background(RoundedRectangle(cornerRadius: Radius.control).fill(Ink.fault.opacity(0.12)))
        .overlay(RoundedRectangle(cornerRadius: Radius.control).strokeBorder(Ink.fault.opacity(0.3)))
    }
}
