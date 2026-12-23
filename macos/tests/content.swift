import Foundation

// The copies the library keeps of what publishers change (Published.swift), against a server in memory.
final class Server: URLProtocol {
    struct Reply { var code = 200; var body = Data(); var headers: [String: String] = [:] }
    nonisolated(unsafe) static var reply: Reply? = Reply()
    nonisolated(unsafe) static var asked: [URLRequest] = []
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        Server.asked.append(request)
        guard let r = Server.reply else { client?.urlProtocol(self, didFailWithError: URLError(.notConnectedToInternet)); return }
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: r.code, httpVersion: nil, headerFields: r.headers)!, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: r.body)
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}

@main
enum PublishedTest {
    static func main() async throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [Server.self]
        let session = URLSession(configuration: config)
        let store = Revalidated(folder: folder, session: session)
        let url = URL(string: "https://example.test/HEAD/poster.webp")!
        let picture = { (d: Data) in d.starts(with: Data("picture".utf8)) }
        func check(_ s: Revalidated) async throws -> Revalidated.Answer { try await s.check(url, limit: 64, works: picture) }
        func fails(_ s: Revalidated) async -> Bool { do { _ = try await check(s); return false } catch { return true } }
        let one = Data("picture 1".utf8), two = Data("picture 2".utf8)

        precondition(store.kept(url) == nil)
        Server.reply = .init(body: one, headers: ["ETag": "\"1\""])
        let first = try await check(store)
        precondition(first.changed && first.data == one && Server.asked.last!.value(forHTTPHeaderField: "If-None-Match") == nil)

        // Another launch: the copy is there before any request, and an unchanged file moves no bytes.
        let later = Revalidated(folder: folder, session: session)
        precondition(later.kept(url) == one)
        Server.reply = .init(code: 304)
        let same = try await check(later)
        precondition(!same.changed && same.data == one && Server.asked.last!.value(forHTTPHeaderField: "If-None-Match") == "\"1\"")

        // The publisher replaced the picture at the same address: the case the library used to miss.
        Server.reply = .init(body: two, headers: ["ETag": "\"2\""])
        let next = try await check(later)
        precondition(next.changed && later.kept(url) == two)

        // Offline, a server error, a sign-in page with status 200, too many bytes: the good copy stays.
        for reply in [nil, .init(code: 500), .init(code: 404), .init(body: Data("<html>".utf8), headers: ["ETag": "\"x\""]),
                      .init(body: Data("picture".utf8) + Data(count: 100))] as [Server.Reply?] {
            Server.reply = reply
            let failed = await fails(later)
            precondition(failed && later.kept(url) == two)
        }
        // And the next request still names the good copy's validator.
        precondition(Server.asked.last!.value(forHTTPHeaderField: "If-None-Match") == "\"2\"")

        // A stop between the two writes: the validator must not vouch for other bytes.
        let body = try FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil).first { $0.pathExtension.isEmpty }!
        try one.write(to: body)
        precondition(later.kept(url) == nil)
        Server.reply = .init(body: two, headers: ["Last-Modified": "Tue, 22 Dec 2026 00:00:00 GMT"])
        _ = try await check(later)
        precondition(Server.asked.last!.value(forHTTPHeaderField: "If-None-Match") == nil && later.kept(url) == two)
        Server.reply = .init(code: 304)
        _ = try await check(later)
        precondition(Server.asked.last!.value(forHTTPHeaderField: "If-Modified-Since") == "Tue, 22 Dec 2026 00:00:00 GMT")
        later.forget(url)
        precondition(later.kept(url) == nil)

        // Asked again after five minutes, or soon when nobody answered.
        var clock = RefreshClock()
        let now = Date()
        precondition(clock.due(now))
        clock.finished(reached: true, now)
        precondition(!clock.due(now.addingTimeInterval(299)) && clock.due(now.addingTimeInterval(300)))
        clock.finished(reached: false, now)
        precondition(!clock.due(now.addingTimeInterval(29)) && clock.due(now.addingTimeInterval(30)))

        // Which files may go.
        let a = String(repeating: "a", count: 64), b = String(repeating: "b", count: 64), c = String(repeating: "c", count: 64), d = String(repeating: "d", count: 64)
        let plan = Data(#"{"format":9,"files":{"x":{"sha256":"\#(a)"}},"later":[{"deep":"\#(b)"}],"name":"\#(a.uppercased())"}"#.utf8)
        precondition(Retention.digests(plan) == [a, b])
        precondition(Retention.digests(Data("{".utf8)) == nil)
        let old = now.addingTimeInterval(-Retention.grace - 1)
        let files = [(sha: a, added: old), (sha: b, added: now), (sha: c, added: now), (sha: d, added: old)]
        // a: old, but named. b: just released. c: an interrupted download. d: left by an old version of the app.
        precondition(Retention.removable(files, named: [a], released: [a, b], now: now) == [b, d])
        print("Published content tests passed")
    }
}
