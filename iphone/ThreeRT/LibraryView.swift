// The library on a phone: the featured project (EdinburghRT), projects from GitHub, Meshy Land's titles when Settings
// turns them on (Preferences.meshyLand); a title's page; adding a project. The parts and the type are the macOS client's (macos/ThreeRT/Theme.swift).
import SwiftUI
import UIKit

struct LibraryView: View {
    @EnvironmentObject var app: AppState
    @EnvironmentObject var library: Library
    @EnvironmentObject var preferences: Preferences
    @ObservedObject private var device = InputDevice.shared
    @Binding var settings: Bool

    private let columns = [GridItem(.adaptive(minimum: 158, maximum: 300), spacing: 12, alignment: .top)]

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                HStack(spacing: 8) {
                    Lockup()
                    Spacer(minLength: 8)
                    Button { app.adding = true } label: { Image(systemName: "plus") }
                        .buttonStyle(InkButtonStyle(kind: .secondary, inset: true)).accessibilityLabel("Add a GitHub project")
                    Button { settings = true } label: { Image(systemName: "gearshape") }
                        .buttonStyle(InkButtonStyle(kind: .ghost, inset: true)).accessibilityLabel("Settings")
                }
                .padding(.bottom, 20)
                if let featured = library.projects.first(where: \.featured) {
                    Hero(project: featured).padding(.bottom, 32)
                }
                SectionHead(title: "From GitHub", note: "Any repository with a threert.json and a published package opens here")
                    .padding(.bottom, 12)
                LazyVGrid(columns: columns, spacing: 14) {
                    ForEach(library.projects) { p in
                        let said = device.admit(library.input(p.id)).badge
                        Card(id: p.id, name: p.name, line: p.repo, badge: !said.isEmpty ? said : p.renderer == "hybrid" ? "Ray traced" : nil, cover: library.covers[p.id],
                             lit: said.isEmpty && p.renderer == "hybrid", dim: !device.admit(library.input(p.id)).ok)
                    }
                    AddCard()
                }
                // Off by default (Settings → Library → Meshy Land games).
                if preferences.meshyLand {
                    SectionHead(title: "Meshy Land", note: "three.js games from meshy.land, checked for ThreeRT · touch controls, or a controller", count: library.titles.count)
                        .padding(.top, 32).padding(.bottom, 12)
                    LazyVGrid(columns: columns, spacing: 14) {
                        ForEach(library.titles) { t in
                            let said = device.admit(library.input(t.id)).badge
                            Card(id: t.id, name: t.name, line: [t.author, t.genre.capitalized].filter { !$0.isEmpty }.joined(separator: " · "),
                                 badge: !said.isEmpty ? said : t.multiplayer ? "Online" : nil, cover: library.covers[t.id], dim: !device.admit(library.input(t.id)).ok)
                        }
                    }
                }
            }
            .frame(maxWidth: 1100)
            .padding(.horizontal, 16)
            .padding(.top, 8).padding(.bottom, 40)
            .frame(maxWidth: .infinity)
        }
        .scrollIndicators(.hidden)
        .refreshable { await library.refresh() }
        .refreshable { await library.refresh() }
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
            if let note { Text(note).font(.caption).foregroundStyle(Ink.mute).fixedSize(horizontal: false, vertical: true) }
        }
    }
}

/// A picture that fills its frame (cropped), or the mark on ink while there is none.
struct Cover: View {
    let image: PlatformImage?
    var body: some View {
        Ink.raised
            .overlay {
                if let image {
                    Image(platform: image).resizable().interpolation(.high).aspectRatio(contentMode: .fill)
                } else {
                    Mark(size: 40)
                }
            }
            .clipped()
    }
}

struct Hero: View {
    let project: Project
    @EnvironmentObject var app: AppState
    @EnvironmentObject var library: Library

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Cover(image: library.covers[project.id]).aspectRatio(16 / 9, contentMode: .fit)
                .overlay(alignment: .top) { LinearGradient(colors: [.black.opacity(0.55), .clear], startPoint: .top, endPoint: .bottom).frame(height: 64) }
                .overlay(alignment: .topLeading) {
                    HStack(spacing: 6) {
                        Badge(text: "Featured", tone: .plain)
                        if project.renderer == "hybrid" { Badge(text: "Hardware ray tracing", tone: .light) }
                    }
                    .padding(12)
                }
            VStack(alignment: .leading, spacing: 8) {
                Text(project.name).font(.geist(28, bold: true)).foregroundStyle(Ink.bone).tracking(-0.6).lineLimit(1)
                Text(project.summary).font(.body).foregroundStyle(Ink.bone2).lineSpacing(3).lineLimit(4).fixedSize(horizontal: false, vertical: true)
                HStack(spacing: 8) {
                    PlayButton(project: project)
                    Button { app.show(project.id) } label: { Text("Details") }.buttonStyle(InkButtonStyle(kind: .secondary))
                }
                .padding(.top, 6)
                if library.installs[project.id] == nil, let line = library.installed(project) ? project.updateLine : project.size?.line {
                    Text(line).font(.mono(11)).foregroundStyle(Ink.bone2)
                }
            }
            .padding(16)
        }
        .raised()
        .clipShape(RoundedRectangle(cornerRadius: Radius.card))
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
                ProgressView(value: install.fraction).progressViewStyle(.linear).tint(Ink.tungsten).frame(maxWidth: wide ? .infinity : 140)
                Text(install.line).font(.mono(11)).foregroundStyle(Ink.bone2)
                    .lineLimit(1).fixedSize()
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

func bytes(_ n: Int64) -> String {
    let f = ByteCountFormatter()
    f.countStyle = .file
    return f.string(fromByteCount: n)
}

struct Card: View {
    let id: String
    let name: String
    let line: String
    var badge: String? = nil
    let cover: PlatformImage?
    var lit = false
    /// The phone cannot play it (InputDevice): dimmed, with its badge, as on Android.
    var dim = false
    @EnvironmentObject var app: AppState

    var body: some View {
        Button { app.show(id) } label: {
            VStack(alignment: .leading, spacing: 0) {
                Cover(image: cover).aspectRatio(16 / 9, contentMode: .fit)
                VStack(alignment: .leading, spacing: 4) {
                    Text(name).font(.title).foregroundStyle(Ink.bone).lineLimit(1)
                    Text(line).font(.caption).foregroundStyle(Ink.mute).lineLimit(1)
                    if let badge { Badge(text: badge, tone: dim ? .warn : lit ? .light : .plain).padding(.top, 2) }
                }
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .opacity(dim ? 0.55 : 1)
            .raised(lit: false)
            .clipShape(RoundedRectangle(cornerRadius: Radius.card))
            .contentShape(Rectangle())
        }
        .buttonStyle(PressStyle())
        .accessibilityLabel(name)
    }
}

/// A card's press: a little smaller while the finger is on it.
struct PressStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label.scaleEffect(configuration.isPressed ? 0.97 : 1).animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

struct AddCard: View {
    @EnvironmentObject var app: AppState
    var body: some View {
        Button { app.adding = true } label: {
            VStack(spacing: 8) {
                Image(systemName: "plus").font(.system(size: 18, weight: .medium))
                Text("Add a GitHub project").font(.title).multilineTextAlignment(.center)
                Text("owner/repo with a threert.json").font(.caption).foregroundStyle(Ink.mute).multilineTextAlignment(.center)
            }
            .foregroundStyle(Ink.bone2)
            .padding(12)
            .frame(maxWidth: .infinity, minHeight: 160)
            .background(RoundedRectangle(cornerRadius: Radius.card).fill(Ink.bone.opacity(0.02)))
            .overlay(RoundedRectangle(cornerRadius: Radius.card).strokeBorder(style: StrokeStyle(lineWidth: 1, dash: [5, 4])).foregroundStyle(Ink.line))
            .contentShape(Rectangle())
        }
        .buttonStyle(PressStyle())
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
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                Button { app.back() } label: { Label("Library", systemImage: "chevron.left") }
                    .buttonStyle(InkButtonStyle(kind: .ghost, inset: true))
                    .padding(.leading, -8)
                Cover(image: library.covers[id]).aspectRatio(16 / 9, contentMode: .fit)
                    .clipShape(RoundedRectangle(cornerRadius: Radius.card))
                    .overlay(RoundedRectangle(cornerRadius: Radius.card).strokeBorder(Ink.hairline))
                VStack(alignment: .leading, spacing: 8) {
                    Text(title?.name ?? project?.name ?? id).font(.geist(28, bold: true)).foregroundStyle(Ink.bone).tracking(-0.6)
                    Text(subtitle(title, project)).font(.body).foregroundStyle(Ink.mute)
                }
                if let title {
                    Button { app.play(title.id) } label: { Label("Play", systemImage: "play.fill") }.buttonStyle(InkButtonStyle(kind: .primary, wide: true))
                        .disabled(!admission.ok)
                }
                if let p = project {
                    PlayButton(project: p, wide: true)
                    if library.installs[p.id] == nil, let line = library.installed(p) ? p.updateLine : p.size?.line {
                        Text(line).font(.mono(11)).foregroundStyle(Ink.bone2)
                    }
                    if let problem = p.problem { Notice(symbol: "arrow.down.circle", text: "The published version can't be opened here. \(problem)" + (library.installed(p) ? ". Play opens the installed copy." : ""), tone: .warn) }
                }
                // Why it can't be played here, or how it plays when not the phone's own way (android/INPUT.md).
                if !admission.detail.isEmpty {
                    Notice(symbol: admission.ok ? "gamecontroller" : "hand.raised", text: admission.detail, tone: admission.ok ? .plain : .warn)
                }
                Text(title?.summary ?? project?.summary ?? "").font(.geist(15)).foregroundStyle(Ink.bone2).lineSpacing(4).fixedSize(horizontal: false, vertical: true)
                if let p = project, p.renderer == "hybrid" {
                    Notice(symbol: "light.max", text: "Hybrid ray tracing: three.js draws the picture, the GPU's ray queries trace shadows, reflections and indirect light. iPhone 15 Pro and later; the switch is beside the picture while you play.", tone: .plain)
                }
                if let failure = library.installs[id]?.failure {
                    Notice(symbol: "exclamationmark.triangle", text: failure, tone: .fault)
                }
                VStack(alignment: .leading, spacing: 8) {
                    if let title {
                        if let page = title.page { LinkLine(symbol: "globe", text: "On Meshy Land", url: page) }
                        Facts(rows: [("Renderer", title.renderer == "webgl" ? "three.js WebGL → WebGPU" : "three.js WebGPU"), ("Controls", InputModel.ways(library.input(id))), ("Source", "meshy.land")])
                    }
                    if let p = project {
                        LinkLine(symbol: "chevron.left.forwardslash.chevron.right", text: p.repo, url: p.page)
                        if let web = p.web, let url = URL(string: web) { LinkLine(symbol: "safari", text: "Web preview (no ray tracing)", url: url) }
                        Facts(rows: [("Renderer", p.renderer == "hybrid" ? "Hybrid ray tracing" : "three.js WebGPU"), ("Controls", InputModel.ways(library.input(id))),
                                     ("Version", (library.installed(p) ? p.installedVersion : p.version) ?? "–"), ("Download", p.size?.download ?? "–"),
                                     ("On disk", (library.installed(p) ? p.bytes : p.size?.disk).map(bytes) ?? "–")])
                        HStack {
                            if library.installed(p) {
                                Button("Remove download") { library.uninstall(p.id) }.buttonStyle(InkButtonStyle(kind: .ghost, inset: true))
                            }
                            if !p.featured {
                                Button("Remove from library") { library.remove(p); app.screen = .library }.buttonStyle(InkButtonStyle(kind: .ghost, inset: true))
                            }
                        }
                    }
                }
            }
            .frame(maxWidth: 720)
            .padding(.horizontal, 16)
            .padding(.top, 8).padding(.bottom, 40)
            .frame(maxWidth: .infinity)
        }
        .scrollIndicators(.hidden)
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
    @Environment(\.openURL) private var openURL
    var body: some View {
        Button { openURL(url) } label: {
            HStack(spacing: 8) {
                Image(systemName: symbol).font(.system(size: 12)).frame(width: 16)
                Text(text).font(.caption).lineLimit(1)
                Spacer(minLength: 0)
                Image(systemName: "arrow.up.right").font(.system(size: 10))
            }
            .foregroundStyle(Ink.bone2)
            .padding(.horizontal, 10).frame(height: 36)
            .background(RoundedRectangle(cornerRadius: Radius.inset).fill(Ink.bone.opacity(0.03)))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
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
                .padding(.vertical, 9)
                if i < rows.count - 1 { Rectangle().fill(Ink.hairline).frame(height: 1) }
            }
        }
        .padding(.horizontal, 12)
        .raised(Radius.control)
        .padding(.top, 4)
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
    @FocusState private var focused: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("Add a GitHub project").font(.section).foregroundStyle(Ink.bone)
            Text("A repository with a threert.json at its root that names a published package. ThreeRT downloads the package once and plays it from this iPhone.")
                .font(.caption).foregroundStyle(Ink.mute).fixedSize(horizontal: false, vertical: true)
            TextField("owner/repo", text: $text)
                .textFieldStyle(.plain).font(.mono(15)).foregroundStyle(Ink.bone)
                .keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled().submitLabel(.go)
                .focused($focused)
                .padding(.horizontal, 12).frame(height: 44)
                .background(RoundedRectangle(cornerRadius: Radius.control).fill(Ink.field))
                .overlay(RoundedRectangle(cornerRadius: Radius.control).strokeBorder(Ink.line))
                .onSubmit(add)
            if let failure { Notice(symbol: "exclamationmark.triangle", text: failure, tone: .fault) }
            HStack {
                Button("Cancel") { dismiss() }.buttonStyle(InkButtonStyle(kind: .ghost))
                Spacer()
                Button(busy ? "Reading threert.json…" : "Add", action: add).buttonStyle(InkButtonStyle(kind: .primary)).disabled(busy || Library.repo(from: text) == nil)
            }
            Spacer(minLength: 0)
        }
        .padding(20)
        .onAppear { focused = true }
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
