// What publishers change without asking the app: a repository's threert.json, its poster, a package's files.json. Each
// lives at an address that keeps its name while its bytes change. This file has the rules for the copies the app keeps
// of them (docs/CONTENT-UPDATES.md): show the last good copy at once, ask the server whether it changed, replace it only
// with bytes that work. No views and no app state, so macos/tests/content.swift can run it.
import CryptoKit
import Foundation

/// The last good copy of each address, with the validators its server gave, in a folder that outlives the app's caches.
final class Revalidated: @unchecked Sendable {
    struct Answer {
        let data: Data
        /// The bytes differ from the copy that was kept before.
        let changed: Bool
    }
    struct Status: LocalizedError {
        let code: Int
        var errorDescription: String? { "HTTP \(code)" }
    }
    private struct Note: Codable {
        var sha256: String
        var etag: String?
        var modified: String?
    }

    let folder: URL
    private let session: URLSession

    init(folder: URL, session: URLSession = .shared) {
        self.folder = folder
        self.session = session
    }

    private static func hex(_ data: Data) -> String { SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined() }
    private func body(_ url: URL) -> URL { folder.appendingPathComponent(Revalidated.hex(Data(url.absoluteString.utf8))) }
    private func note(_ url: URL) -> URL { body(url).appendingPathExtension("json") }

    private func load(_ url: URL) -> (data: Data, note: Note)? {
        guard let data = try? Data(contentsOf: body(url)),
              let note = try? JSONDecoder().decode(Note.self, from: Data(contentsOf: note(url))),
              // A stop between the two writes leaves a body its note does not describe. Its validators would then
              // keep the wrong bytes for good.
              note.sha256 == Revalidated.hex(data) else { return nil }
        return (data, note)
    }

    /// The copy on disk. No network.
    func kept(_ url: URL) -> Data? { load(url)?.data }

    func forget(_ url: URL) {
        try? FileManager.default.removeItem(at: note(url))
        try? FileManager.default.removeItem(at: body(url))
    }

    /// The bytes `url` has now. An unchanged file costs one request without a body (304). Bytes `works` refuses, such as
    /// a hotel's sign-in page or half a picture, throw and leave the kept copy as it is.
    func check(_ url: URL, limit: Int, timeout: TimeInterval = 10, works: (Data) -> Bool) async throws -> Answer {
        let before = load(url)
        // The validators are ours: URLCache would answer from its own copy while that is fresh.
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeout)
        if let etag = before?.note.etag { request.setValue(etag, forHTTPHeaderField: "If-None-Match") }
        else if let modified = before?.note.modified { request.setValue(modified, forHTTPHeaderField: "If-Modified-Since") }
        let (data, response) = try await session.data(for: request)
        let http = response as? HTTPURLResponse
        let code = http?.statusCode ?? 0
        if code == 304, let before { return Answer(data: before.data, changed: false) }
        guard code == 200 else { throw Status(code: code) }
        guard data.count <= limit, works(data) else { throw Failure("\(url.lastPathComponent) is not what it should be") }
        let now = Note(sha256: Revalidated.hex(data), etag: http?.value(forHTTPHeaderField: "ETag"), modified: http?.value(forHTTPHeaderField: "Last-Modified"))
        let changed = now.sha256 != before?.note.sha256
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        if changed { try? data.write(to: body(url), options: .atomic) }
        if let note = try? JSONEncoder().encode(now) { try? note.write(to: self.note(url), options: .atomic) }
        return Answer(data: data, changed: changed)
    }
}

/// When the library asks again. Not on every glance at the app, and soon after a failure.
struct RefreshClock {
    static let interval: TimeInterval = 5 * 60
    static let retry: TimeInterval = 30
    private(set) var next = Date.distantPast
    func due(_ now: Date = Date()) -> Bool { now >= next }
    /// `reached`: at least one publisher answered.
    mutating func finished(reached: Bool, _ now: Date = Date()) {
        next = now.addingTimeInterval(reached ? RefreshClock.interval : RefreshClock.retry)
    }
}

/// A project's published package, when the app last asked.
struct Publication: Codable, Hashable {
    /// The files.json asked for. A manifest can name another one since.
    var url: URL
    /// SHA-256 of its bytes: what identifies a package. Publishers may keep a version number while files change.
    var digest: String
    var version: String?
    /// Why this client cannot open it.
    var problem: String?
    /// Bytes an update moves: the files this device does not have.
    var download: Int64?
    var checked: Date
}

/// Which downloaded files may go. A file stays while any installed package or bundled title names it.
enum Retention {
    /// An interrupted download keeps what it has for this long, so the next try continues it.
    static let grace: TimeInterval = 7 * 24 * 3600

    /// Every SHA-256 a plan names, wherever a later format puts it. nil when the plan cannot be read: then nothing may go.
    static func digests(_ plan: Data) -> Set<String>? {
        guard let root = try? JSONSerialization.jsonObject(with: plan) else { return nil }
        var found: Set<String> = []
        func visit(_ value: Any) {
            if let object = value as? [String: Any] { object.values.forEach(visit) }
            else if let list = value as? [Any] { list.forEach(visit) }
            else if let text = value as? String, text.utf8.count == 64, text.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }) { found.insert(text) }
        }
        visit(root)
        return found
    }

    /// `released`: what a replaced or removed package named. Those go at once, other unnamed files after `grace`.
    static func removable(_ files: [(sha: String, added: Date)], named: Set<String>, released: Set<String>, now: Date = Date()) -> [String] {
        files.filter { !named.contains($0.sha) && (released.contains($0.sha) || now.timeIntervalSince($0.added) > grace) }.map(\.sha)
    }
}
