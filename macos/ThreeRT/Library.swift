import Foundation
import SwiftUI

// The library: projects from GitHub, and the Meshy Land titles this build checked
// (page/catalog.json, the Android catalog with its module plans), which the
// library shows only when Settings turns them on (Preferences.meshyLand). A GitHub
// project is any repository with a threert.json at its root that names a
// published package (docs/PROJECTS.md): the package's files.json lists
// every file with its digest, the app downloads them once and opens the
// project from that copy.

/// A GitHub repository's threert.json, the fields the app reads.
struct Manifest: Decodable {
    /// A requirements object in place of a mode selects the default WebGPU
    /// renderer. The package checks its requirements before running the game.
    struct Renderer: Decodable {
        let mode: String
        private enum Keys: String, CodingKey { case requiredFeatures }
        init(from decoder: Decoder) throws {
            if let name = try? decoder.singleValueContainer().decode(String.self) { mode = name }
            else {
                _ = try decoder.container(keyedBy: Keys.self)
                mode = "webgpu"
            }
        }
    }
    var name: String?
    var id: String?
    var version: String?
    var description: String?
    var renderer: Renderer?
    var package: String?
    var web: String?
    var poster: String?
    var author: String?
    var resolution: Int?
    var input: InputDeclaration?
}

/// What a package costs: the bytes a download moves and the bytes it keeps. Servers often compress a package's files
/// on the way (EdinburghRT's are stored brotli-compressed: 643 MB of files, 206 MB over the network), so the files.json
/// sizes overstate the download. Library.probe asks the server: a HEAD request per file with the encodings URLSession
/// accepts, whose Content-Length is what a download of it moves. A file whose server names no length (compressed on the
/// fly) counts at its full size, so `transfer` is then an upper bound.
struct PackageSize: Codable, Hashable {
    /// The files.json (SHA-256 of its bytes) these are for.
    var digest: String
    /// Bytes to download.
    var transfer: Int64
    /// Bytes stored: the files decoded.
    var disk: Int64
    /// Every file's server named its length.
    var exact: Bool
    /// Path in files.json → bytes it moves, for progress.
    var files: [String: Int64]

    /// "206 MB download · 643 MB on disk" ("≈" when a server named no length).
    var line: String { "\(exact ? "" : "≈")\(bytes(transfer)) download · \(bytes(disk)) on disk" }
    var download: String { (exact ? "" : "≈") + bytes(transfer) }
}

/// A project from GitHub.
struct Project: Codable, Hashable, Identifiable {
    var repo: String
    var name: String
    var summary: String
    var renderer: String
    var package: String?
    var web: String?
    var poster: String?
    var version: String?
    var resolution: Int?
    /// The digest of the files.json installed, and its size on disk.
    var installed: String?
    /// A later GitHub manifest may point to another folder before that update can run.
    var installedURL: URL?
    var bytes: Int64?
    /// The installed package's own version: `version` is the repository's, which can be ahead.
    var installedVersion: String?
    /// The package the publisher has now (Library.check).
    var published: Publication?
    /// The published package's download and disk sizes (Library.measure).
    var size: PackageSize?
    var featured = false
    /// What each way of playing it needs (threert.json `input`; android/INPUT.md). nil: it declares none, and plays in
    /// the device's mode.
    var input: InputDeclaration?

    var id: String { "github.com/" + repo }
    var owner: String { String(repo.split(separator: "/").first ?? "") }
    var page: URL { URL(string: "https://github.com/" + repo)! }
    /// The package's files.json.
    var filesURL: URL? {
        guard let package, var url = URL(string: package), url.scheme == "https" else { return nil }
        if url.pathExtension.lowercased() != "json" { url = url.appendingPathComponent("files.json") }
        return url
    }

    /// A package other than the installed one is published. Play brings it in.
    var behind: Bool {
        guard let installed, let published else { return false }
        return published.url == filesURL && published.digest != installed
    }
    /// Why the published package cannot be opened here, if so. An installed copy still plays.
    var problem: String? { published.flatMap { $0.url == filesURL && $0.digest != installed ? $0.problem : nil } }
    var updates: Bool { behind && problem == nil }
    /// "12 MB update", under Play.
    var updateLine: String? {
        guard updates, let n = published?.download, n > 0 else { return nil }
        return ByteCountFormatter.string(fromByteCount: n, countStyle: .file) + " update"
    }

    static let edinburgh = Project(
        repo: "threert/EdinburghRT", name: "EdinburghRT",
        summary: "Walk the Royal Mile past St Giles' Cathedral, ray traced: 3.95 million triangles of Edinburgh's Old Town, with hardware ray-traced shadows, reflections and indirect light.",
        renderer: "hybrid", package: "https://edinburgh.threert.app/threert/", web: "https://edinburgh.threert.app/play/",
        poster: "https://raw.githubusercontent.com/threert/EdinburghRT/HEAD/docs/after-rain.webp", version: nil, resolution: 1080, featured: true,
        input: InputDeclaration(touch: .init(needs: ["input.touch"], controls: "page"), keyboard: .init(needs: ["input.text", "input.pointer"])))
}

/// A Meshy Land title from the catalog.
struct Title: Identifiable, Hashable {
    let id: String
    let name: String
    let author: String
    let genre: String
    let summary: String
    let renderer: String
    let page: URL?
    let multiplayer: Bool
}

/// An install under way, in bytes over the network (PackageSize.transfer: what a progress bar should count).
struct Install: Equatable {
    var done: Int64 = 0
    var total: Int64 = 0
    /// The total is an upper bound (PackageSize.exact).
    var exact = true
    var failure: String?
    var fraction: Double { total > 0 ? min(1, Double(done) / Double(total)) : 0 }
    /// "48 MB of 206 MB", or what it is doing before it knows.
    var line: String { total > 0 ? "\(bytes(done)) of \(exact ? "" : "≈")\(bytes(total))" : "Reading the package…" }
}

/// Bytes arriving for the files an install is downloading, from URLSession's delegate queue.
private final class Meter: @unchecked Sendable {
    private let lock = NSLock()
    private var bytes: [String: Int64] = [:]
    func set(_ path: String, _ n: Int64) { lock.lock(); bytes[path] = n; lock.unlock() }
    func clear(_ path: String) { lock.lock(); bytes[path] = nil; lock.unlock() }
    var sum: Int64 { lock.lock(); defer { lock.unlock() }; return bytes.values.reduce(0, +) }
}

@MainActor
final class Library: ObservableObject {
    static let shared = Library()

    @Published private(set) var titles: [Title] = []
    @Published private(set) var projects: [Project] = []
    @Published private(set) var covers: [String: PlatformImage] = [:]
    @Published private(set) var installs: [String: Install] = [:]
    @Published private(set) var problem: String?
    /// The digest of each project's poster on screen ("bundled" for the app's own), for the test state (Hooks).
    private(set) var pictures: [String: String] = [:]
    private var entries: [String: [String: Any]] = [:]
    /// Manifests, posters and files.json, each kept with its validators (Published.swift).
    private let listing = Revalidated(folder: Paths.support.appendingPathComponent("listing", isDirectory: true))
    private var clock = RefreshClock()
    private var refreshing: Task<Void, Never>?

    private init() {
        loadCatalog()
        loadProjects()
        wake()
    }

    // ---- Meshy Land ------------------------------------------------------------------------

    private func loadCatalog() {
        guard let url = Bundle.main.url(forResource: "catalog", withExtension: "json", subdirectory: "page"),
              let data = try? Data(contentsOf: url),
              let catalog = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let games = catalog["games"] as? [[String: Any]] else {
            problem = "The bundled catalog is missing"
            return
        }
        let images = catalog["coverImages"] as? [String: String] ?? [:]
        var list: [Title] = []
        for g in games {
            guard let slug = g["slug"] as? String, g["entry"] is String, g["playUrl"] is String, (g["source"] as? String) == "meshy.land" else { continue }
            entries[slug] = g
            list.append(Title(id: slug, name: g["title"] as? String ?? slug, author: g["author"] as? String ?? "", genre: g["genre"] as? String ?? "",
                              summary: (g["start"] as? String) ?? (g["description"] as? String) ?? "",
                              renderer: g["renderer"] as? String ?? "webgpu", page: (g["pageUrl"] as? String).flatMap(URL.init(string:)),
                              multiplayer: g["multiplayer"] as? Bool ?? false))
            if let uri = images[slug], let comma = uri.firstIndex(of: ","), let bytes = Data(base64Encoded: String(uri[uri.index(after: comma)...])), let image = PlatformImage(data: bytes) {
                covers[slug] = image
            }
        }
        titles = list
    }

    /// What the page needs to open a Meshy Land title.
    func launch(_ title: Title) throws -> Launch {
        guard var game = entries[title.id], let play = game["playUrl"] as? String, let url = URL(string: play),
              let entry = game["entry"] as? String, let sha = game["entrySha256"] as? String else { throw Failure("\(title.name) is not in this build's catalog") }
        guard let planURL = Bundle.main.url(forResource: sha, withExtension: "json", subdirectory: "page/plans"),
              let data = try? Data(contentsOf: planURL),
              let revision = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let modules = revision["modules"] as? [String: Any],
              (modules[entry] as? [String: Any])?["sha256"] as? String == sha else { throw Failure("Missing verified game revision") }
        game["revision"] = revision
        let base = url.deletingLastPathComponent()
        var pins: [URL: String] = [:]
        let pageFiles = revision["files"] as? [String: Any] ?? [:]
        for (path, plan) in modules.merging(pageFiles, uniquingKeysWith: { module, _ in module }) {
            if let plan = plan as? [String: Any], let sha = plan["sha256"] as? String, let u = URL(string: path, relativeTo: url)?.absoluteURL { pins[u] = sha }
        }
        if let metadata = revision["metadata"] as? [String: String] {
            for (name, sha) in metadata where name.hasSuffix(".json") {
                if let u = URL(string: name, relativeTo: url)?.absoluteURL, u.absoluteString.hasPrefix(base.absoluteString) { pins[u] = sha }
            }
        }
        var package: [String: Any] = ["source": "Meshy Land", "files": play, "digest": sha]
        if let requirements = game["rendererRequirements"] { package["rendererRequirements"] = requirements }
        return Launch(kind: .hosted, id: title.id, title: title.name, game: game, url: url, renderer: title.renderer,
                      scope: .hosted(base: base), pins: pins, resolution: 0, package: package)
    }

    // ---- GitHub projects --------------------------------------------------------------------

    private static var projectsFile: URL { Paths.support.appendingPathComponent("projects.json") }
    private static func filesCopy(_ p: Project) -> URL {
        Paths.support.appendingPathComponent("packages", isDirectory: true).appendingPathComponent(p.repo.replacingOccurrences(of: "/", with: "__") + ".files.json")
    }

    private func loadProjects() {
        var list = (try? JSONDecoder().decode([Project].self, from: Data(contentsOf: Library.projectsFile))) ?? []
        if let i = list.firstIndex(where: { $0.id.lowercased() == Project.edinburgh.id.lowercased() }) {
            list[i].featured = true
            if list[i].input == nil { list[i].input = Project.edinburgh.input }
        }
        else { list.insert(Project.edinburgh, at: 0) }
        for i in list.indices where list[i].installed != nil {
            if list[i].installedURL == nil { list[i].installedURL = list[i].filesURL }
            // Installed before the two versions were kept apart: the package says its own.
            if list[i].installedVersion == nil {
                list[i].installedVersion = (try? Data(contentsOf: Library.filesCopy(list[i]))).flatMap { try? PackageFiles.parse($0) }?.version
            }
        }
        projects = list
        for p in list { keptPoster(p) }
        // The app's own picture is for a first launch without a network, never in place of the publisher's.
        if covers[Project.edinburgh.id] == nil, let url = Bundle.main.url(forResource: "edinburghrt", withExtension: "webp", subdirectory: "featured"),
           let image = PlatformImage(contentsOfFile: url.path) {
            covers[Project.edinburgh.id] = image
            pictures[Project.edinburgh.id] = "bundled"
        }
    }

    private func saveProjects() {
        try? FileManager.default.createDirectory(at: Paths.support, withIntermediateDirectories: true)
        if let data = try? JSONEncoder().encode(projects) { try? data.write(to: Library.projectsFile, options: .atomic) }
    }

    func project(_ id: String) -> Project? { projects.first { $0.id.lowercased() == id.lowercased() } }

    /// A title's or project's `input` (android/INPUT.md), for InputDevice.admit; nil when it declares none.
    func input(_ id: String) -> Any? {
        if let entry = entries[id] { return entry["input"] }
        return project(id)?.input?.json
    }

    /// "owner/repo", "github.com/owner/repo", an https://github.com address or a threert:// link → "owner/repo".
    nonisolated static func repo(from text: String) -> String? {
        var s = text.trimmingCharacters(in: .whitespacesAndNewlines)
        for prefix in ["threert://", "threerts://", "https://", "http://"] where s.lowercased().hasPrefix(prefix) { s = String(s.dropFirst(prefix.count)) }
        if s.lowercased().hasPrefix("www.") { s = String(s.dropFirst(4)) }
        if s.lowercased().hasPrefix("github.com/") { s = String(s.dropFirst("github.com/".count)) }
        let parts = s.split(separator: "/").prefix(2).map { String($0) }
        guard parts.count == 2 else { return nil }
        let name = parts[1].hasSuffix(".git") ? String(parts[1].dropLast(4)) : parts[1]
        let ok = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-_."))
        guard !parts[0].isEmpty, !name.isEmpty, parts[0].unicodeScalars.allSatisfy(ok.contains), name.unicodeScalars.allSatisfy(ok.contains) else { return nil }
        return parts[0] + "/" + name
    }

    /// Reads a repository's threert.json and adds (or updates) the project.
    @discardableResult
    func add(repo: String) async throws -> Project {
        let manifest = try await fetchManifest(repo)
        var p = project("github.com/" + repo) ?? Project(repo: repo, name: repo.components(separatedBy: "/").last ?? repo, summary: "", renderer: "webgpu")
        apply(manifest, to: &p)
        if let i = projects.firstIndex(where: { $0.id.lowercased() == p.id.lowercased() }) { projects[i] = p } else { projects.append(p) }
        saveProjects()
        Task { await refreshPoster(p.id) }
        return p
    }

    /// The whole listing is the manifest's: a field its author removed goes here too.
    private func apply(_ m: Manifest, to p: inout Project) {
        p.name = m.name.flatMap { $0.isEmpty ? nil : $0 } ?? p.repo.components(separatedBy: "/").last ?? p.repo
        p.summary = m.description ?? ""
        p.renderer = m.renderer?.mode ?? "webgpu"
        p.package = m.package
        p.web = m.web
        p.version = m.version
        p.resolution = m.resolution
        p.input = m.input
        p.poster = m.poster.map {
            $0.hasPrefix("https://") ? $0 : "https://raw.githubusercontent.com/\(p.repo)/HEAD/" + $0.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        }
    }

    private static func manifestURL(_ repo: String) -> URL { URL(string: "https://raw.githubusercontent.com/\(repo)/HEAD/threert.json")! }

    private func fetchManifest(_ repo: String) async throws -> Manifest {
        do {
            // Any JSON object is the repository's word. What this app cannot read in it is said below.
            let data = try await listing.check(Library.manifestURL(repo), limit: 1 << 20) { (try? JSONSerialization.jsonObject(with: $0)) is [String: Any] }.data
            do { return try JSONDecoder().decode(Manifest.self, from: data) } catch { throw Failure("\(repo)'s threert.json is not valid: \(error.localizedDescription)") }
        } catch let status as Revalidated.Status {
            throw Failure(status.code == 404 ? "github.com/\(repo) has no threert.json at its root" : "GitHub answered HTTP \(status.code) for \(repo)")
        }
    }

    /// The library is on screen (launch, back to the app, back from a game): asks the publishers what changed, unless it
    /// just did. Never during a game, which has the network and the GPU to itself.
    func wake() {
        guard !Hooks.installedOnly, refreshing == nil, clock.due() else { return }
        startRefresh()
    }

    /// Asks now (the iPhone's pull to refresh), and returns when every publisher answered or did not.
    func refresh() async {
        if Hooks.installedOnly { return }
        if refreshing == nil { startRefresh() }
        await refreshing?.value
    }

    private func startRefresh() {
        refreshing = Task {
            var reached = false
            await withTaskGroup(of: Bool.self) { group in
                for p in projects { group.addTask { await self.refresh(p.id) } }
                for await answered in group where answered { reached = true }
            }
            saveProjects()
            clock.finished(reached: reached)
            refreshing = nil
            await sweep()
        }
    }

    /// One project: its manifest, then what the manifest names. Quietly: what is kept stays when nobody answers.
    private func refresh(_ id: String) async -> Bool {
        guard let p = project(id) else { return false }
        let m = try? await fetchManifest(p.repo)
        if let m, let i = projects.firstIndex(where: { $0.id == p.id }) {
            var q = projects[i]
            apply(m, to: &q)
            if q != projects[i] { projects[i] = q }
        }
        await refreshPoster(p.id)
        await check(p.id)
        return m != nil
    }

    func remove(_ p: Project) {
        guard !p.featured else { return }
        release(p)
        projects.removeAll { $0.id == p.id }
        try? FileManager.default.removeItem(at: Library.filesCopy(p))
        for url in [Library.manifestURL(p.repo), p.poster.flatMap(URL.init(string:)), p.filesURL] { if let url { listing.forget(url) } }
        covers[p.id] = nil
        saveProjects()
        Task { await sweep() }
    }

    private func keptPoster(_ p: Project) {
        guard let url = p.poster.flatMap(URL.init(string:)), let data = listing.kept(url), let image = PlatformImage(data: data) else { return }
        covers[p.id] = image
        pictures[p.id] = sha256Hex(data)
    }

    private func refreshPoster(_ id: String) async {
        guard let p = project(id), let url = p.poster.flatMap(URL.init(string:)), url.scheme == "https",
              let answer = try? await listing.check(url, limit: 16 << 20, timeout: 30, works: { PlatformImage(data: $0) != nil }) else { return }
        let sha = sha256Hex(answer.data)
        // The manifest may have named another picture meanwhile.
        guard pictures[p.id] != sha, project(id)?.poster == p.poster, let image = PlatformImage(data: answer.data) else { return }
        covers[p.id] = image
        pictures[p.id] = sha
    }

    // ---- Downloaded files nothing uses any more ----------------------------------------------

    /// Files of packages that were replaced or removed since the app started (Retention).
    private var released: Set<String> = []
    private var commits = 0
    /// What the bundled Meshy Land titles pin: their files stay for playing offline.
    private nonisolated static let bundled: Set<String>? = {
        guard let plans = Bundle.main.urls(forResourcesWithExtension: "json", subdirectory: "page/plans") else { return nil }
        var all: Set<String> = []
        for url in plans {
            guard let data = try? Data(contentsOf: url), let found = Retention.digests(data) else { return nil }
            all.formUnion(found)
        }
        return all
    }()

    /// The installed package of `p` is about to be replaced or removed.
    private func release(_ p: Project) {
        commits += 1
        if let old = try? Data(contentsOf: Library.filesCopy(p)), let files = Retention.digests(old) { released.formUnion(files) }
    }

    private var busy: Bool { AppState.shared.playing || installs.values.contains { $0.failure == nil } }

    /// Deletes downloaded files no package names (Retention). An update used to leave the files it replaced forever.
    func sweep() async {
        guard !busy else { return }
        let released = released, at = commits
        let folder = Paths.support.appendingPathComponent("packages", isDirectory: true)
        let gone: [String]? = await Task.detached(priority: .utility) {
            guard var named = Library.bundled else { return nil }
            let copies = (try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)) ?? []
            for copy in copies where copy.lastPathComponent.hasSuffix(".files.json") {
                guard let data = try? Data(contentsOf: copy), let files = Retention.digests(data) else { return nil }
                named.formUnion(files)
            }
            return Retention.removable(Blobs.list(), named: named, released: released)
        }.value
        // Deleting happens on the main actor, where installs start: none began, and no package changed, since the look.
        guard let gone, !busy, at == commits else { return }
        for sha in gone { try? FileManager.default.removeItem(at: Blobs.url(sha)) }
        self.released = []
    }

    func installed(_ p: Project) -> Bool { p.installed != nil && FileManager.default.fileExists(atPath: Library.filesCopy(p).path) }

    /// Downloads the project's package: files.json, then every file it lists (checked against its digest).
    func install(_ id: String, candidate: Data? = nil) async throws {
        guard let p = project(id), let filesURL = p.filesURL else { throw Failure("This project has not published a ThreeRT package yet") }
        installs[id] = Install()
        do {
            let data: Data
            if let candidate { data = candidate }
            else {
                let request = URLRequest(url: filesURL, cachePolicy: .reloadIgnoringLocalCacheData)
                let (body, response) = try await URLSession.shared.data(for: request)
                guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw Failure("No package at \(filesURL.absoluteString)") }
                data = body
            }
            let files = try PackageFiles.parse(data)
            let digest = sha256Hex(data)
            // Progress counts bytes over the network: each file's compressed length where its server compresses it.
            var size = project(id)?.size
            if size?.digest != digest {
                size = await Library.probe(files, at: filesURL, digest: digest)
                if let i = projects.firstIndex(where: { $0.id == id }) { projects[i].size = size }
            }
            let transfer = { (path: String, file: PackageFiles.File) -> Int64 in size?.files[path] ?? file.bytes }
            installs[id]?.total = files.files.reduce(0) { $0 + transfer($1.key, $1.value) }
            installs[id]?.exact = size?.exact ?? false
            let missing = files.files.filter { !Blobs.has($0.value.sha256) }
            var done = files.files.filter { Blobs.has($0.value.sha256) }.reduce(0) { $0 + transfer($1.key, $1.value) }
            installs[id]?.done = done
            let meter = Meter()
            // URLSession reports decoded bytes as they arrive; each file's share of its transfer size stands for them.
            let ticker = Task { @MainActor [weak self] in
                while !Task.isCancelled {
                    try? await Task.sleep(for: .milliseconds(250))
                    if self?.installs[id] != nil { self?.installs[id]?.done = done + meter.sum }
                }
            }
            defer { ticker.cancel() }
            try await withThrowingTaskGroup(of: Int64.self) { group in
                var queue = Array(missing)
                func next() {
                    guard let (path, file) = queue.popLast() else { return }
                    guard let url = URL(string: path, relativeTo: filesURL)?.absoluteURL, url.host == filesURL.host else { return }
                    let moves = transfer(path, file)
                    group.addTask {
                        try await Library.fetch(url, sha: file.sha256) { decoded in
                            meter.set(path, file.bytes > 0 ? min(moves, decoded * moves / file.bytes) : 0)
                        }
                        meter.clear(path)
                        return moves
                    }
                }
                for _ in 0..<4 { next() }
                while let moved = try await group.next() {
                    done += moved
                    installs[id]?.done = done + meter.sum
                    next()
                }
            }
            try Task.checkCancellation()
            guard let current = project(id), current.filesURL == filesURL, current.installed == p.installed else {
                throw Failure("The project changed during this download. Please try again.")
            }
            release(p)
            try files.commit(to: Library.filesCopy(p), hasBlob: Blobs.has)
            if let i = projects.firstIndex(where: { $0.id == id }) {
                projects[i].installed = digest
                projects[i].installedURL = filesURL
                projects[i].bytes = files.total
                projects[i].installedVersion = files.version
                projects[i].published = Publication(url: filesURL, digest: digest, version: files.version, checked: Date())
            }
            saveProjects()
            installs[id] = nil
            await sweep()
        } catch {
            installs[id]?.failure = installed(p)
                ? "Playing the installed copy. " + error.localizedDescription
                : error.localizedDescription
            throw error
        }
    }

    /// Asks for the project's published files.json: whether it is the installed package, whether this client can open it,
    /// and what a download of it moves. One request when it has not changed. `measure`: the sizes of an installed, current
    /// package too, for its page.
    func check(_ id: String, measure: Bool = false) async {
        guard !Hooks.installedOnly, let p = project(id), let filesURL = p.filesURL, !measuring.contains(id) else { return }
        measuring.insert(id)
        defer { measuring.remove(id) }
        guard let data = try? await listing.check(filesURL, limit: 8 << 20, works: { (try? JSONSerialization.jsonObject(with: $0)) is [String: Any] }).data else { return }
        let digest = sha256Hex(data)
        var published = Publication(url: filesURL, digest: digest, checked: Date())
        var size = p.size
        do {
            let files = try PackageFiles.parse(data)
            published.version = files.version
            if size?.digest != digest, measure || digest != p.installed { size = await Library.probe(files, at: filesURL, digest: digest) }
            var seen: Set<String> = []
            published.download = files.files.reduce(0) {
                seen.insert($1.value.sha256).inserted && !Blobs.has($1.value.sha256) ? $0 + ((size?.digest == digest ? size?.files[$1.key] : nil) ?? $1.value.bytes) : $0
            }
        } catch { published.problem = error.localizedDescription }
        // An install that finished meanwhile knows better.
        guard let i = projects.firstIndex(where: { $0.id == id }), projects[i].filesURL == filesURL, projects[i].installed == p.installed else { return }
        projects[i].size = size
        projects[i].published = published
        saveProjects()
    }
    private var measuring: Set<String> = []

    /// A HEAD for each file of a package (8 at a time): the bytes a download of it moves (PackageSize).
    nonisolated static func probe(_ files: PackageFiles, at filesURL: URL, digest: String) async -> PackageSize {
        var sizes: [String: Int64] = [:]
        var exact = true
        await withTaskGroup(of: (String, Int64?).self) { group in
            var queue = Array(files.files)
            func next() {
                guard let (path, file) = queue.popLast() else { return }
                group.addTask {
                    guard let url = URL(string: path, relativeTo: filesURL)?.absoluteURL, url.host == filesURL.host else { return (path, nil) }
                    var head = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 10)
                    head.httpMethod = "HEAD"
                    guard let (_, response) = try? await URLSession.shared.data(for: head), let http = response as? HTTPURLResponse, http.statusCode == 200,
                          let length = http.value(forHTTPHeaderField: "Content-Length").flatMap({ Int64($0) }) else { return (path, nil) }
                    // Uncompressed, the body is the file: a length that is not its size is not the file's.
                    let encoding = http.value(forHTTPHeaderField: "Content-Encoding")?.lowercased() ?? "identity"
                    if encoding == "identity", length != file.bytes { return (path, nil) }
                    return (path, length)
                }
            }
            for _ in 0..<8 { next() }
            while let (path, length) = await group.next() {
                if let length { sizes[path] = length } else { exact = false; sizes[path] = files.files[path]?.bytes ?? 0 }
                next()
            }
        }
        return PackageSize(digest: digest, transfer: sizes.values.reduce(0, +), disk: files.total, exact: exact, files: sizes)
    }

    nonisolated private static func fetch(_ url: URL, sha: String, progress: (@Sendable (Int64) -> Void)? = nil) async throws {
        try await withCheckedThrowingContinuation { (go: CheckedContinuation<Void, Error>) in
            _ = HTTP.shared.download(url, progress: progress) { file, _, error in
                guard let file else { return go.resume(throwing: error ?? Failure("Download failed: \(url.lastPathComponent)")) }
                if Blobs.adopt(file, sha: sha) { go.resume() }
                else {
                    try? FileManager.default.removeItem(at: file)
                    go.resume(throwing: Failure("\(url.lastPathComponent) does not match the package's digest"))
                }
            }
        }
    }

    /// Brings an installed project up to its published package: reads files.json (briefly; offline,
    /// the installed copy plays) and, when it changed, downloads the files the new one adds.
    func updateIfNeeded(_ id: String) async {
        guard let p = project(id), installed(p), let filesURL = p.filesURL else { return }
        let request = URLRequest(url: filesURL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 6)
        guard let (data, response) = try? await URLSession.shared.data(for: request),
              (response as? HTTPURLResponse)?.statusCode == 200,
              let current = project(id), current.filesURL == filesURL, current.installed == p.installed else { return }
        if sha256Hex(data) == p.installed {
            if let i = projects.firstIndex(where: { $0.id == id }) {
                projects[i].published = Publication(url: filesURL, digest: p.installed ?? "", version: p.installedVersion, checked: Date())
            }
            if installs[id]?.failure != nil { installs[id] = nil }
            return
        }
        // Commit exactly the plan just checked, even if the server changes mid-update.
        try? await install(id, candidate: data)
    }

    /// Removes a project's downloaded files, except those another package lists too.
    func uninstall(_ id: String) {
        guard let i = projects.firstIndex(where: { $0.id == id }) else { return }
        release(projects[i])
        try? FileManager.default.removeItem(at: Library.filesCopy(projects[i]))
        projects[i].installed = nil
        projects[i].installedURL = nil
        projects[i].bytes = nil
        projects[i].installedVersion = nil
        installs[id] = nil
        saveProjects()
        Task { await sweep() }
    }

    /// What the page needs to open an installed project.
    func launch(_ p: Project) throws -> Launch {
        guard let filesURL = p.installedURL ?? p.filesURL, let data = try? Data(contentsOf: Library.filesCopy(p)) else { throw Failure("\(p.name) is not installed") }
        let files = try PackageFiles.parse(data)
        guard let index = URL(string: files.html ?? "index.html", relativeTo: filesURL)?.absoluteURL else { throw Failure("Invalid package") }
        var pins: [URL: String] = [:]
        for (path, file) in files.files {
            if let u = URL(string: path, relativeTo: filesURL)?.absoluteURL, u.host == filesURL.host { pins[u] = file.sha256 }
        }
        for (path, plan) in files.modules {
            if let plan = plan as? [String: Any], let sha = plan["sha256"] as? String, let u = URL(string: path, relativeTo: index)?.absoluteURL { pins[u] = sha }
        }
        var game: [String: Any] = [
            "slug": p.id, "id": p.id, "title": p.name, "author": p.owner, "entry": files.entry,
            "renderer": files.renderer ?? p.renderer,
            "revision": ["modules": files.modules],
        ]
        if let input = files.input ?? p.input?.json { game["input"] = input }
        if let hybrid = files.hybrid { game["hybrid"] = hybrid }
        if let hybridV2 = files.hybridV2 { game["hybridV2"] = hybridV2 }
        var package = files.about.merging(["source": "GitHub", "files": filesURL.absoluteString]) { $1 }
        // Whether this copy is the published one, for the compatibility report.
        if let now = p.published, now.url == p.filesURL {
            var said: [String: Any] = ["digest": now.digest, "checked": ISO8601DateFormatter().string(from: now.checked)]
            said["version"] = now.version
            said["problem"] = now.problem
            package["published"] = said
        }
        var origin = URLComponents()
        origin.scheme = "https"
        origin.host = filesURL.host
        origin.path = "/"
        return Launch(kind: .package, id: p.id, title: p.name, game: game, url: index, renderer: files.renderer ?? p.renderer,
                      scope: .package(origin: origin.url!, root: filesURL.deletingLastPathComponent()), pins: pins, resolution: files.resolution ?? p.resolution ?? 0,
                      bytes: files.total, package: package)
    }

    /// Bytes the downloaded packages and pinned files take.
    func cacheSize() -> Int64 { Blobs.size() }

    func clearCache() {
        Blobs.clear()
        URLCache.shared.removeAllCachedResponses()
        for i in projects.indices { projects[i].installed = nil; projects[i].installedURL = nil; projects[i].installedVersion = nil; projects[i].bytes = nil }
        try? FileManager.default.removeItem(at: Paths.support.appendingPathComponent("packages"))
        saveProjects()
    }
}
