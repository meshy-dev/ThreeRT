// The library: the featured project (EdinburghRT), projects from GitHub, those in folders of this Mac (LocalView.swift),
// and Meshy Land's titles when Settings turns them on (Preferences.meshyLand).
import AppKit
import SwiftUI

struct LibraryView: View {
    @EnvironmentObject var app: AppState
    @EnvironmentObject var library: Library
    @EnvironmentObject var settings: Preferences
    @ObservedObject private var device = InputDevice.shared

    var body: some View {
        GeometryReader { geo in
            let width = max(320, min(1180, geo.size.width - 56))
            let columns = Array(repeating: GridItem(.flexible(), spacing: 16), count: min(4, max(1, Int((width + 16) / 256))))
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    if let featured = library.projects.first(where: \.featured) {
                        Hero(project: featured, wide: width >= 900).padding(.bottom, 40)
                    }
                    SectionHead(title: "From GitHub", note: "Any repository with a threert.json and a published package opens here")
                        .padding(.bottom, 14)
                    LazyVGrid(columns: columns, spacing: 20) {
                        ForEach(library.projects) { p in
                            let admission = device.admit(library.input(p.id))
                            Card(id: p.id, name: p.name, line: p.repo, badge: !admission.badge.isEmpty ? admission.badge : p.renderer == "hybrid" ? "Ray traced" : nil,
                                 cover: library.covers[p.id], lit: admission.badge.isEmpty && p.renderer == "hybrid", dim: !admission.ok)
                        }
                        AddCard(symbol: "plus", title: "Add a GitHub project", note: "owner/repo with a threert.json") { app.adding = true }
                    }
                    LocalSection(columns: columns).padding(.top, 40)
                    // Off by default (Settings → Library → Meshy Land games).
                    if settings.meshyLand {
                        SectionHead(title: "Meshy Land", note: "three.js games from meshy.land, checked for ThreeRT · keyboard and mouse, or a controller", count: library.titles.count)
                            .padding(.top, 40).padding(.bottom, 14)
                        LazyVGrid(columns: columns, spacing: 20) {
                            ForEach(library.titles) { t in
                                let admission = device.admit(library.input(t.id))
                                Card(id: t.id, name: t.name, line: [t.author, t.genre.capitalized].filter { !$0.isEmpty }.joined(separator: " · "),
                                     badge: !admission.badge.isEmpty ? admission.badge : t.multiplayer ? "Online" : nil, cover: library.covers[t.id], dim: !admission.ok)
                            }
                        }
                    }
                }
                .frame(width: width)
                .padding(.top, 28).padding(.bottom, 56)
                .frame(maxWidth: .infinity)
            }
        }
    }
}

struct SectionHead: View {
    let title: String
    var note: String? = nil
    var count: Int? = nil
    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                Text(title).font(.section).foregroundStyle(Ink.bone).tracking(-0.4)
                if let count { Text("\(count)").font(.body).foregroundStyle(Ink.faint) }
            }
            if let note { Text(note).font(.caption).foregroundStyle(Ink.mute) }
        }
    }
}

/// A picture that fills its frame (cropped), or the mark on ink while there is none.
struct Cover: View {
    let image: NSImage?
    var body: some View {
        // (The picture fills whatever frame it is given, never sizing the frame itself.)
        Ink.raised
            .overlay {
                if let image {
                    Image(nsImage: image).resizable().interpolation(.high).aspectRatio(contentMode: .fill)
                } else {
                    Mark(size: 44)
                }
            }
            .clipped()
    }
}

struct Hero: View {
    let project: Project
    let wide: Bool
    @EnvironmentObject var app: AppState
    @EnvironmentObject var library: Library

    var body: some View {
        ZStack(alignment: .bottomLeading) {
            Cover(image: library.covers[project.id]).frame(maxWidth: .infinity, maxHeight: .infinity)
            LinearGradient(stops: [.init(color: .black.opacity(0.85), location: 0), .init(color: .black.opacity(0.45), location: 0.5), .init(color: .clear, location: 0.85)],
                           startPoint: .bottomLeading, endPoint: .topTrailing)
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 8) {
                    Badge(text: "Featured", tone: .plain)
                    if project.renderer == "hybrid" { Badge(text: "Hardware ray tracing", tone: .light) }
                }
                Text(project.name).font(.geist(40, bold: true)).foregroundStyle(Ink.bone).tracking(-1).lineLimit(1)
                Text(project.summary).font(.body).foregroundStyle(Ink.bone2).lineSpacing(3).lineLimit(3).frame(maxWidth: 560, alignment: .leading)
                HStack(spacing: 8) {
                    PlayButton(project: project)
                    Button { app.show(project.id) } label: { Text("Details") }.buttonStyle(InkButtonStyle(kind: .secondary))
                    if let web = project.web, let url = URL(string: web) {
                        Button { NSWorkspace.shared.open(url) } label: { Label("Web preview", systemImage: "safari") }.buttonStyle(InkButtonStyle(kind: .ghost))
                    }
                }
                .padding(.top, 4)
                if library.installs[project.id] == nil, let line = library.installed(project) ? project.updateLine : project.size?.line {
                    Text(line).font(.mono(11)).foregroundStyle(Ink.bone2)
                }
            }
            .padding(28)
        }
        .frame(maxWidth: .infinity)
        .frame(height: wide ? 420 : 340)
        .clipShape(RoundedRectangle(cornerRadius: Radius.card))
        .overlay(RoundedRectangle(cornerRadius: Radius.card).strokeBorder(Ink.hairline))
        .contentShape(Rectangle())
        .onTapGesture { app.show(project.id) }
    }
}

/// Play for an installed project; Download (with its progress) for one that is not.
struct PlayButton: View {
    let project: Project
    var wide = false
    @EnvironmentObject var app: AppState
    @EnvironmentObject var library: Library
    @ObservedObject private var device = InputDevice.shared

    var body: some View {
        let admission = device.admit(library.input(project.id))
        if !admission.ok {
            Badge(text: admission.badge, tone: .warn)
        } else if let install = library.installs[project.id], install.failure == nil {
            HStack(spacing: 10) {
                ProgressView(value: install.fraction).progressViewStyle(.linear).tint(Ink.tungsten).frame(width: wide ? 220 : 160)
                Text(install.line).font(.mono(11)).foregroundStyle(Ink.bone2)
            }
            .frame(height: 36)
        } else if library.installed(project) {
            Button { app.start(project) } label: { Label(project.updates ? "Update and play" : "Play", systemImage: project.updates ? "arrow.down.circle.fill" : "play.fill") }.buttonStyle(InkButtonStyle(kind: .primary, wide: wide))
        } else if project.filesURL == nil {
            Badge(text: "No package published yet", tone: .warn)
        } else {
            Button { app.start(project) } label: { Label("Download and play", systemImage: "arrow.down.circle.fill") }
            .buttonStyle(InkButtonStyle(kind: .primary, wide: wide))
        }
    }
}

struct Card: View {
    let id: String
    let name: String
    let line: String
    var badge: String? = nil
    let cover: NSImage?
    var lit = false
    /// This Mac cannot play it (InputDevice): dimmed, with its badge.
    var dim = false
    @EnvironmentObject var app: AppState
    @State private var hover = false

    var body: some View {
        Button { app.show(id) } label: {
            VStack(alignment: .leading, spacing: 0) {
                ZStack(alignment: .bottomTrailing) {
                    Cover(image: cover).aspectRatio(16 / 9, contentMode: .fit)
                    if hover {
                        Image(systemName: "play.fill").font(.system(size: 12, weight: .bold)).foregroundStyle(Color(hex: 0x08090b))
                            .frame(width: 30, height: 30).background(Circle().fill(Ink.bone)).padding(10)
                            .transition(.opacity)
                    }
                }
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 8) {
                        Text(name).font(.title).foregroundStyle(Ink.bone).lineLimit(1)
                        Spacer(minLength: 0)
                        if let badge { Badge(text: badge, tone: dim ? .warn : lit ? .light : .plain) }
                    }
                    Text(line).font(.caption).foregroundStyle(Ink.mute).lineLimit(1)
                }
                .padding(12)
            }
            .opacity(dim ? 0.55 : 1)
            .raised(lit: hover)
            .clipShape(RoundedRectangle(cornerRadius: Radius.card))
            .scaleEffect(hover ? 1.01 : 1)
            .animation(.easeOut(duration: 0.15), value: hover)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
        .accessibilityLabel(name)
    }
}

struct AddCard: View {
    let symbol: String
    let title: String
    let note: String
    let action: () -> Void
    @State private var hover = false
    var body: some View {
        Button(action: action) {
            VStack(spacing: 10) {
                Image(systemName: symbol).font(.system(size: 20, weight: .medium))
                Text(title).font(.title)
                Text(note).font(.caption).foregroundStyle(Ink.mute)
            }
            .foregroundStyle(hover ? Ink.bone : Ink.bone2)
            .frame(maxWidth: .infinity, minHeight: 200)
            .background(RoundedRectangle(cornerRadius: Radius.card).fill(Ink.bone.opacity(hover ? 0.05 : 0.02)))
            .overlay(RoundedRectangle(cornerRadius: Radius.card).strokeBorder(style: StrokeStyle(lineWidth: 1, dash: [5, 4])).foregroundStyle(hover ? Ink.lineStrong : Ink.line))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
    }
}

// ---------------------------------------------------------------------------------------------- a title's page

struct DetailView: View {
    let id: String
    @EnvironmentObject var app: AppState
    @EnvironmentObject var library: Library
    @ObservedObject private var device = InputDevice.shared

    var body: some View {
        let title = library.titles.first { $0.id == id }
        let project = library.project(id)
        let admission = device.admit(library.input(id))
        GeometryReader { geo in
            let width = max(320, min(1080, geo.size.width - 56))
            ScrollView {
                VStack(alignment: .leading, spacing: 24) {
                    Cover(image: library.covers[id]).aspectRatio(16 / 9, contentMode: .fit)
                        .frame(maxHeight: 520)
                        .clipShape(RoundedRectangle(cornerRadius: Radius.card))
                        .overlay(RoundedRectangle(cornerRadius: Radius.card).strokeBorder(Ink.hairline))
                    HStack(alignment: .top, spacing: 32) {
                        VStack(alignment: .leading, spacing: 12) {
                            Text(title?.name ?? project?.name ?? id).font(.geist(34, bold: true)).foregroundStyle(Ink.bone).tracking(-0.8)
                            Text(subtitle(title, project)).font(.body).foregroundStyle(Ink.mute)
                            Text(title?.summary ?? project?.summary ?? "").font(.geist(15)).foregroundStyle(Ink.bone2).lineSpacing(4).frame(maxWidth: 620, alignment: .leading)
                            if let p = project, p.renderer == "hybrid" {
                                Notice(symbol: "light.max", text: "Hybrid ray tracing: three.js draws the picture, the GPU's ray queries trace shadows, reflections and indirect light. Toggle it with ⌘T while playing.", tone: .plain)
                                    .frame(maxWidth: 620)
                            }
                            if let p = project, let problem = p.problem {
                                Notice(symbol: "arrow.down.circle", text: "The published version can't be opened here. \(problem)" + (library.installed(p) ? ". Play opens the installed copy." : ""), tone: .warn)
                                    .frame(maxWidth: 620)
                            }
                            if let failure = library.installs[id]?.failure {
                                Notice(symbol: "exclamationmark.triangle", text: failure, tone: .fault)
                            }
                            // Why it can't be played here, or how it plays when not the Mac's own way (android/INPUT.md).
                            if !admission.detail.isEmpty {
                                Notice(symbol: admission.ok ? "gamecontroller" : "hand.raised", text: admission.detail, tone: admission.ok ? .plain : .warn)
                                    .frame(maxWidth: 620)
                            }
                        }
                        Spacer(minLength: 0)
                        VStack(alignment: .leading, spacing: 10) {
                            if let title {
                                Button { app.play(title.id) } label: { Label("Play", systemImage: "play.fill") }.buttonStyle(InkButtonStyle(kind: .primary, wide: true))
                                    .disabled(!admission.ok)
                                if let page = title.page { LinkLine(symbol: "globe", text: "On Meshy Land", url: page) }
                                Facts(rows: [("Renderer", title.renderer == "webgl" ? "three.js WebGL → WebGPU" : "three.js WebGPU"), ("Controls", InputModel.ways(library.input(id))), ("Source", "meshy.land")])
                            }
                            if let p = project {
                                PlayButton(project: p, wide: true)
                                if library.installs[p.id] == nil, let line = p.updateLine { Text(line).font(.mono(11)).foregroundStyle(Ink.bone2) }
                                LinkLine(symbol: "chevron.left.forwardslash.chevron.right", text: p.repo, url: p.page)
                                if let web = p.web, let url = URL(string: web) { LinkLine(symbol: "safari", text: "Web preview (no ray tracing)", url: url) }
                                Facts(rows: [("Renderer", p.renderer == "hybrid" ? "Hybrid ray tracing" : "three.js WebGPU"), ("Controls", InputModel.ways(library.input(id))),
                                             ("Version", (library.installed(p) ? p.installedVersion : p.version) ?? "–"), ("Download", p.size?.download ?? "–"),
                                             ("On disk", (library.installed(p) ? p.bytes : p.size?.disk).map(bytes) ?? "–")])
                                if library.installed(p) {
                                    Button("Remove download") { library.uninstall(p.id) }.buttonStyle(InkButtonStyle(kind: .ghost, inset: true))
                                }
                                if !p.featured {
                                    Button("Remove from library") { library.remove(p); app.screen = .library }.buttonStyle(InkButtonStyle(kind: .ghost, inset: true))
                                }
                            }
                        }
                        .frame(width: 280)
                    }
                }
                .frame(width: width)
                .padding(.top, 28).padding(.bottom, 56)
                .frame(maxWidth: .infinity)
            }
        }
        .task { await library.check(id, measure: true) }
    }

    private func subtitle(_ t: Title?, _ p: Project?) -> String {
        if let t { return [t.author.isEmpty ? nil : "by " + t.author, t.genre.capitalized, t.multiplayer ? "Online" : nil].compactMap { $0 }.joined(separator: " · ") }
        if let p { return "github.com/" + p.repo }
        return ""
    }
}

struct LinkLine: View {
    let symbol: String
    let text: String
    let url: URL
    @State private var hover = false
    var body: some View {
        Button { NSWorkspace.shared.open(url) } label: {
            HStack(spacing: 8) {
                Image(systemName: symbol).font(.system(size: 12)).frame(width: 16)
                Text(text).font(.caption).lineLimit(1)
                Spacer(minLength: 0)
                Image(systemName: "arrow.up.right").font(.system(size: 10))
            }
            .foregroundStyle(hover ? Ink.bone : Ink.bone2)
            .padding(.horizontal, 10).frame(height: 30)
            .background(RoundedRectangle(cornerRadius: Radius.inset).fill(Ink.bone.opacity(hover ? 0.06 : 0.02)))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
    }
}

struct Facts: View {
    let rows: [(String, String)]
    var body: some View {
        VStack(spacing: 0) {
            ForEach(rows.indices, id: \.self) { i in
                HStack {
                    Text(rows[i].0).font(.caption).foregroundStyle(Ink.mute)
                    Spacer()
                    Text(rows[i].1).font(.caption).foregroundStyle(Ink.bone2).multilineTextAlignment(.trailing)
                }
                .padding(.vertical, 8)
                if i < rows.count - 1 { Rectangle().fill(Ink.hairline).frame(height: 1) }
            }
        }
        .padding(.horizontal, 12)
        .raised(Radius.control)
        .padding(.top, 6)
    }
}

// ---------------------------------------------------------------------------------------------- adding a project

struct AddProjectSheet: View {
    @EnvironmentObject var app: AppState
    @EnvironmentObject var library: Library
    @Environment(\.dismiss) private var dismiss
    @State private var text = ""
    @State private var busy = false
    @State private var failure: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("Add a GitHub project").font(.section).foregroundStyle(Ink.bone)
            Text("A repository with a threert.json at its root that names a published package. ThreeRT downloads the package once and plays it from this Mac.")
                .font(.caption).foregroundStyle(Ink.mute).fixedSize(horizontal: false, vertical: true)
            TextField("owner/repo", text: $text)
                .textFieldStyle(.plain).font(.mono(13)).foregroundStyle(Ink.bone)
                .padding(.horizontal, 12).frame(height: 36)
                .background(RoundedRectangle(cornerRadius: Radius.control).fill(Ink.field))
                .overlay(RoundedRectangle(cornerRadius: Radius.control).strokeBorder(Ink.line))
                .onSubmit(add)
            if let failure { Notice(symbol: "exclamationmark.triangle", text: failure, tone: .fault) }
            HStack {
                Button("Cancel") { dismiss() }.buttonStyle(InkButtonStyle(kind: .ghost)).keyboardShortcut(.cancelAction)
                Spacer()
                Button(busy ? "Reading threert.json…" : "Add", action: add).buttonStyle(InkButtonStyle(kind: .primary)).disabled(busy || Library.repo(from: text) == nil)
                    .keyboardShortcut(.defaultAction)
            }
        }
        .padding(24)
        .frame(width: 460)
        .background(Ink.bg)
    }

    private func add() {
        guard let repo = Library.repo(from: text), !busy else { return }
        busy = true
        failure = nil
        Task {
            do {
                let p = try await library.add(repo: repo)
                dismiss()
                app.show(p.id)
            } catch {
                failure = error.localizedDescription
            }
            busy = false
        }
    }
}
