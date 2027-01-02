// Projects in folders of this Mac: the ones a person works on, by hand or with a coding agent (docs/PROJECTS.md).
//
// The client carries the part of `threert` that makes a project and serves one (Resources/tools, staged by
// tools/project-tools.ts) and runs it with Node.js, which it downloads the first time (cli/node.json). `threert serve`
// builds the project's package again on every save, and the player opens it again. Nothing is installed or uploaded, and
// nothing is written into the folder.
import AppKit
import SwiftUI

struct LocalProject: Hashable, Identifiable {
    let folder: URL
    var name: String
    var summary = ""
    var renderer = "webgpu"
    var version: String?
    var input: InputDeclaration?
    /// The picture that its threert.json names.
    var poster: URL?
    /// Why it cannot be opened as it is now.
    var problem: String?

    /// Its library id, which also names its saves. A project that moves is another one.
    var id: String { "local-" + sha256Hex(Data(folder.path.utf8)).prefix(16) }
    /// "~/Projects/my-room"
    var path: String { (folder.path as NSString).abbreviatingWithTildeInPath }

    /// What the folder's threert.json says. Its builder checks the rest (cli/src/manifest.ts).
    init(reading folder: URL) throws {
        self.folder = folder
        name = folder.lastPathComponent
        let files = FileManager.default
        guard let data = files.contents(atPath: folder.appendingPathComponent("threert.json").path) else {
            throw Failure(!files.fileExists(atPath: folder.path) ? "The folder \(path) is gone"
                : files.fileExists(atPath: folder.appendingPathComponent("threert.config.json").path)
                ? "\(name) was made with ThreeRT 0.5. Its scene code (@threert/scene) does not run in this version, which plays three.js"
                : "\(name) has no threert.json, which names the project's code. See github.com/meshy-dev/ThreeRT/blob/main/docs/PROJECTS.md")
        }
        let m: Manifest
        do { m = try JSONDecoder().decode(Manifest.self, from: data) } catch { throw Failure("The threert.json of \(name) is not valid: \(error.localizedDescription)") }
        if let given = m.name, !given.isEmpty { name = given }
        summary = m.description ?? ""
        renderer = m.renderer?.mode ?? "webgpu"
        version = m.version
        input = m.input
        if let poster = m.poster, !poster.contains("://") { self.poster = folder.appendingPathComponent(poster) }
    }

    /// One in the library whose threert.json cannot be read now.
    init(_ folder: URL, problem: String) {
        self.folder = folder
        name = folder.lastPathComponent
        self.problem = problem
    }
}

@MainActor
final class LocalProjects: ObservableObject {
    static let shared = LocalProjects()

    /// What is being done before there is a game to show.
    struct Work: Equatable {
        var label: String
        /// Bytes that have arrived, and all of them.
        var progress: (done: Int64, total: Int64)?
        static func == (a: Work, b: Work) -> Bool { a.label == b.label && a.progress?.done == b.progress?.done }
    }

    @Published private(set) var projects: [LocalProject] = []
    @Published private(set) var covers: [String: PlatformImage] = [:]
    @Published private(set) var work: Work?
    /// Why a project could not be built, by its id. While it plays, the game goes on as it was before.
    @Published private(set) var failures: [String: String] = [:]
    /// How many times a project was opened in the player since it was started, for the test state (Hooks).
    private(set) var opened = 0

    /// The project that is being started or played, and its server.
    private var current: (id: String, tool: Tool?, server: URL?, launch: Launch?)?
    private var starting: Task<Void, Never>?

    private static var list: URL { Paths.support.appendingPathComponent("folders.json") }

    private init() { reload() }

    func project(_ id: String) -> LocalProject? { projects.first { $0.id == id } }

    /// Reads the folders again: names and pictures change while someone works on them.
    func reload() {
        let paths = (try? JSONDecoder().decode([String].self, from: Data(contentsOf: LocalProjects.list))) ?? []
        show(paths.map { URL(fileURLWithPath: $0, isDirectory: true) })
    }

    private func show(_ folders: [URL]) {
        let now = folders.map { folder in
            do { return try LocalProject(reading: folder) } catch { return LocalProject(folder, problem: error.localizedDescription) }
        }
        if now != projects { projects = now }
        covers = Dictionary(uniqueKeysWithValues: now.compactMap { p in p.poster.flatMap { PlatformImage(contentsOfFile: $0.path) }.map { (p.id, $0) } })
    }

    private func save(_ folders: [URL]) {
        if let data = try? JSONEncoder().encode(folders.map(\.path)) { try? data.write(to: LocalProjects.list, options: .atomic) }
        show(folders)
    }

    // ---- New, Open, Remove -------------------------------------------------------------------

    /// File › New Project…
    func askNew() {
        if AppState.shared.playing { AppState.shared.stop() }
        let panel = NSSavePanel()
        panel.title = "New Project"
        panel.message = "A folder with a small ray traced three.js scene to start from"
        panel.nameFieldLabel = "Name:"
        panel.nameFieldStringValue = "My Scene"
        panel.prompt = "Create"
        panel.canCreateDirectories = true
        if panel.runModal() == .OK, let folder = panel.url { create(folder) }
    }

    /// File › Open Project…
    func askOpen() {
        if AppState.shared.playing { AppState.shared.stop() }
        let panel = NSOpenPanel()
        panel.title = "Open Project"
        panel.message = "The folder of a project, with its threert.json"
        panel.prompt = "Open"
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        if panel.runModal() == .OK, let folder = panel.url { open(folder) }
    }

    func create(_ folder: URL) {
        stop()
        let name = folder.lastPathComponent
        starting = Task {
            do {
                let node = try await node()
                work = Work(label: "Making \(name)")
                try await Tool.run(node, ["init", folder.path, "--template", "raytraced"])
                try Task.checkCancellation()
                open(folder)
            } catch is CancellationError {
            } catch {
                work = nil
                AppState.shared.notice = "\(name): \(error.localizedDescription)"
            }
        }
    }

    /// Adds the folder to the library, if it is a project, and plays it.
    func open(_ folder: URL) {
        let folder = folder.standardizedFileURL
        do {
            let p = try LocalProject(reading: folder)
            save([folder] + projects.map(\.folder).filter { $0.path != folder.path })
            AppState.shared.screen = .detail(p.id)
            start(p.id)
        } catch {
            work = nil
            AppState.shared.notice = error.localizedDescription
        }
    }

    /// The folder stays as it is.
    func remove(_ p: LocalProject) {
        if current?.id == p.id { stop() }
        failures[p.id] = nil
        save(projects.map(\.folder).filter { $0.path != p.folder.path })
    }

    // ---- Playing -----------------------------------------------------------------------------

    /// Builds and plays the project. False when there is none with this id.
    @discardableResult
    func start(_ id: String) -> Bool {
        guard let p = project(id) else { return false }
        // Its server runs: only the page starts again.
        if let current, current.id == id, let launch = current.launch {
            AppState.shared.present(launch)
            return true
        }
        stop()
        failures[id] = nil
        opened = 0
        current = (id, nil, nil, nil)
        starting = Task {
            do {
                let node = try await node()
                work = Work(label: "Building \(p.name)")
                let tool = Tool(node, ["serve", "--project", p.folder.path])
                current?.tool = tool
                for try await line in try tool.lines() {
                    guard line.hasPrefix(#"{"threert":"#), let said = (try? JSONSerialization.jsonObject(with: Data(line.utf8))) as? [String: String] else { continue }
                    try Task.checkCancellation()
                    await hear(said, id)
                }
                try Task.checkCancellation()
                failed(id, tool.trouble ?? "threert stopped")
            } catch is CancellationError {
            } catch { failed(id, error.localizedDescription) }
        }
        return true
    }

    /// The player was left, or something else plays.
    func stop() {
        starting?.cancel()
        starting = nil
        work = nil
        let tool = current?.tool
        current = nil
        tool?.end()
    }

    private func hear(_ said: [String: String], _ id: String) async {
        switch said["threert"] {
        case "serving":
            current?.server = said["url"].flatMap(URL.init(string:))
        case "ready":
            guard let server = current?.server else { return }
            do {
                let request = URLRequest(url: server.appendingPathComponent("files.json"), cachePolicy: .reloadIgnoringLocalCacheData)
                let files = try PackageFiles.parse(await URLSession.shared.data(for: request).0)
                guard current?.id == id, !Task.isCancelled else { return }
                // (The page's address. Nobody answers there: all of the project comes from its server.)
                var launch = try Launch(files, at: URL(string: "https://app.threert.local/files.json")!, id: id, title: files.name ?? "", renderer: "webgpu", source: "A folder on this Mac")
                launch.server = server
                current?.launch = launch
                work = nil
                failures[id] = nil
                opened += 1
                reload()
                AppState.shared.present(launch)
            } catch { failed(id, error.localizedDescription) }
        case "failed":
            failed(id, said["error"] ?? "It does not build")
        default: break
        }
    }

    /// A game that plays goes on, and its server waits for the next save. One that never started is started again by Play.
    private func failed(_ id: String, _ reason: String) {
        guard current?.id == id else { return }
        failures[id] = reason
        if current?.launch == nil { stop() }
    }

    // ---- Node.js -----------------------------------------------------------------------------

    private struct Runtime: Decodable {
        struct Download: Decodable { let url: URL; let sha256: String; let bytes: Int64 }
        let version: String
        let mac: Download
        enum CodingKeys: String, CodingKey { case version, mac = "macos-arm64" }
    }
    private var fetching: Task<URL, Error>?

    /// Node.js, which runs `threert` and the project's own build tools. It is not part of the app's download: most people
    /// only play.
    private func node() async throws -> URL {
        let wanted = try JSONDecoder().decode(Runtime.self, from: Data(contentsOf: Tool.folder.appendingPathComponent("cli/node.json")))
        let tools = Paths.support.appendingPathComponent("tools", isDirectory: true), home = tools.appendingPathComponent("node-" + wanted.version, isDirectory: true)
        let node = home.appendingPathComponent("bin/node")
        if FileManager.default.isExecutableFile(atPath: node.path) { return node }
        work = Work(label: "Getting Node.js, which builds projects. This happens once", progress: (0, wanted.mac.bytes))
        if fetching == nil {
            fetching = Task {
                let file: URL = try await withCheckedThrowingContinuation { go in
                    _ = HTTP.shared.download(wanted.mac.url, progress: { done in
                        Task { @MainActor in if self.work?.progress != nil { self.work?.progress?.done = done } }
                    }) { file, _, error in
                        if let file { go.resume(returning: file) } else { go.resume(throwing: Failure("Node.js could not be downloaded from nodejs.org: \(error?.localizedDescription ?? "no answer")")) }
                    }
                }
                try await Task.detached {
                    defer { try? FileManager.default.removeItem(at: file) }
                    guard sha256Hex(file: file) == wanted.mac.sha256 else { throw Failure("Node.js from nodejs.org is not the file that this version expects") }
                    // What is unpacked takes its place at once, when all of it is there. Only the program is needed.
                    let fresh = tools.appendingPathComponent("fresh-" + UUID().uuidString, isDirectory: true)
                    try FileManager.default.createDirectory(at: fresh, withIntermediateDirectories: true)
                    defer { try? FileManager.default.removeItem(at: fresh) }
                    let tar = Process()
                    tar.executableURL = URL(fileURLWithPath: "/usr/bin/tar")
                    tar.arguments = ["-xJf", file.path, "-C", fresh.path, "--strip-components", "1", "*/bin/node"]
                    try tar.run()
                    tar.waitUntilExit()
                    guard tar.terminationStatus == 0 else { throw Failure("Node.js could not be unpacked") }
                    for old in (try? FileManager.default.contentsOfDirectory(at: tools, includingPropertiesForKeys: nil)) ?? [] where old.lastPathComponent.hasPrefix("node-") {
                        try? FileManager.default.removeItem(at: old)
                    }
                    try FileManager.default.moveItem(at: fresh, to: home)
                }.value
                return node
            }
        }
        defer { fetching = nil }
        let got = try await fetching!.value
        try Task.checkCancellation()
        return got
    }
}

/// A run of the client's `threert`.
final class Tool {
    /// The commands the client has (tools/project-tools.ts).
    static let folder = Bundle.main.resourceURL!.appendingPathComponent("tools", isDirectory: true)

    private let process = Process()
    private let input = Pipe(), output = Pipe(), errors = Pipe()
    private let lock = NSLock()
    private var said = Data()

    init(_ node: URL, _ arguments: [String]) {
        process.executableURL = node
        process.arguments = [Tool.folder.appendingPathComponent("cli/threert.ts").path] + arguments
        // An app has not the PATH of a terminal. A project's own build tools may look for more than Node.js there.
        var environment = ProcessInfo.processInfo.environment
        environment["PATH"] = [node.deletingLastPathComponent().path, "/opt/homebrew/bin", "/usr/local/bin", environment["PATH"] ?? "/usr/bin:/bin:/usr/sbin:/sbin"].joined(separator: ":")
        process.environment = environment
        process.standardInput = input
        process.standardOutput = output
        process.standardError = errors
        errors.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let more = handle.availableData
            if more.isEmpty { handle.readabilityHandler = nil }
            guard let self else { return }
            self.lock.withLock { self.said = (self.said + more).suffix(4096) }
        }
    }

    /// What it prints, line by line, until it ends.
    func lines() throws -> AsyncLineSequence<FileHandle.AsyncBytes> {
        try process.run()
        return output.fileHandleForReading.bytes.lines
    }

    /// What it last said was wrong.
    var trouble: String? {
        let text = lock.withLock { String(decoding: said, as: UTF8.self) }.trimmingCharacters(in: .whitespacesAndNewlines)
        return text.isEmpty ? nil : text.replacingOccurrences(of: "threert: ", with: "")
    }

    /// `threert serve` ends with its input, and so it does when the app is gone.
    func end() { try? input.fileHandleForWriting.close() }

    /// A command that does one thing.
    static func run(_ node: URL, _ arguments: [String]) async throws {
        let tool = Tool(node, arguments)
        for try await _ in try tool.lines() {}
        tool.process.waitUntilExit()
        if tool.process.terminationStatus != 0 { throw Failure(tool.trouble ?? "threert \(arguments[0]) failed") }
    }
}
