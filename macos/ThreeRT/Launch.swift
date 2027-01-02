// What the player opens and shows, shared by ThreeRT for macOS and for iPhone (iphone/): each has its own Page (the
// native page in a CAMetalLayer, the HUD's web view, input) around these.
import Foundation
import WebKit

/// The stage every page lays out on, as on Android: 960×540 logical pixels.
let StageWidth: CGFloat = 960
let StageHeight: CGFloat = 540

/// What the player opens: a checked Meshy Land title or a GitHub project's package.
struct Launch {
    enum Kind { case hosted, package }
    let kind: Kind
    /// The library id: a catalog slug or "github.com/owner/repo".
    let id: String
    let title: String
    /// The catalog entry the page reads as `boot.game`, its plan in `revision`.
    let game: [String: Any]
    /// The publisher's index.html.
    let url: URL
    /// "webgpu" | "webgl" | "hybrid".
    let renderer: String
    /// Packages import the host's Three.js. A hosted WebGPU title typically
    /// carries its own copy, but its feature check uses the host renderer.
    var needsThree: Bool {
        kind == .package || renderer == "hybrid" || renderer == "webgl" || game["rendererRequirements"] != nil
    }
    let scope: Resources.Scope
    let pins: [URL: String]
    /// The most pixels (height) the title asks for.
    let resolution: Int
    /// A package's files as stored (its files.json total), for the loading card's progress; 0 for a hosted title.
    var bytes: Int64 = 0
    /// Consumed by the shared runtime. Only the matching project can receive a validated entry key.
    var openLink: String?
    /// Who has its files, in place of its address: `threert serve`, for a project in a folder of this Mac (Local.swift).
    var server: URL?
    /// Where it comes from and what it declares, for the compatibility report (Reports.swift, `boot.package`).
    var package: [String: Any] = [:]
}

extension Launch {
    /// A package by its files.json, which is at `filesURL`. What the package does not say of itself, `renderer`, `input` and
    /// `resolution` do.
    init(_ files: PackageFiles, at filesURL: URL, id: String, title: String, renderer: String, source: String,
         author: String = "", input: Any? = nil, resolution: Int = 0) throws {
        guard let index = URL(string: files.html ?? "index.html", relativeTo: filesURL)?.absoluteURL else { throw Failure("Invalid package") }
        var pins: [URL: String] = [:]
        for (path, file) in files.files {
            if let u = URL(string: path, relativeTo: filesURL)?.absoluteURL, u.host == filesURL.host { pins[u] = file.sha256 }
        }
        for (path, plan) in files.modules {
            if let plan = plan as? [String: Any], let sha = plan["sha256"] as? String, let u = URL(string: path, relativeTo: index)?.absoluteURL { pins[u] = sha }
        }
        let renderer = files.renderer ?? renderer
        var game: [String: Any] = ["slug": id, "id": id, "title": title, "author": author, "entry": files.entry, "renderer": renderer,
                                   "revision": ["modules": files.modules]]
        game["input"] = files.input ?? input
        game["hybrid"] = files.hybrid
        game["hybridV2"] = files.hybridV2
        var origin = URLComponents()
        origin.scheme = "https"
        origin.host = filesURL.host
        origin.path = "/"
        self.init(kind: .package, id: id, title: title, game: game, url: index, renderer: renderer,
                  scope: .package(origin: origin.url!, root: filesURL.deletingLastPathComponent()), pins: pins, resolution: files.resolution ?? resolution,
                  bytes: files.total, package: files.about.merging(["source": source, "files": filesURL.absoluteString]) { $1 })
    }
}

/// What the SwiftUI player shows around the game.
final class PlayerState: ObservableObject {
    /// A publisher's preparation job takes priority over the file-only fallback until first draw.
    @Published var preparation: (label: String, percent: Int)?
    @Published var stage = "Opening"
    /// Something to show: the first frame, or the HUD's first layout (a page may show its CSS menu before it draws).
    @Published var presented = false
    /// The first WebGPU frame reached the screen. Until then the player shows the title's poster and the loading
    /// line behind the page's view (and behind its HUD, once that has laid out), never a black screen.
    @Published var drawn = false
    /// What the page has read of its package (each file once), of `expected` (Launch.bytes).
    @Published var served: Int64 = 0
    @Published var expected: Int64 = 0
    /// The page is waiting on files.
    @Published var reading = false
    @Published var failure: String?
    @Published var locked = false
    /// The panel with the rendering statistics is over the game (docs/STATS.md).
    @Published var statsShown = false
    // The ray tracing switch (RayTracing.swift, docs/RAY-TRACING-SWITCH.md).
    /// The open title is a hybrid project: the only kind with a switch.
    @Published var hybrid = false
    /// The page has reported ({type:"rayTracing"}) since the title opened.
    @Published var rayReported = false
    /// A hybrid project's ray tracing: nil until the page reports (or when it can't trace), then whether it is on.
    @Published var rayTracing: Bool?
    @Published var rayTracingAvailable = false
    /// Why the page draws raster when it can't trace (the report's `reason`; "hardware": no ray queries).
    @Published var rayReason: String?
    /// The switch was used: what it asked for, until the picture has it.
    @Published var rayAsked: Bool?
    /// This project can't draw raster on this GPU (RayLocks): tracing stays on.
    @Published var rayLocked = false
    /// The short line over the picture after a change.
    @Published var rayNotice: RayNotice?
    /// The explainer card is up (the Mac: hovering the pill; iPhone: a long press).
    @Published var rayExplainer = false
    /// The page has answered the switch since it was used; the next frame on screen settles it.
    var rayAnswered = false
    var rayAskToken = 0, rayNoticeToken = 0
    /// The title was reopened traced after it failed raster: say so with its first report.
    var rayAnnounceLock = false
    @Published var received: Int64 = 0
    /// The compatibility report is open over the player (Reports.swift).
    @Published var reportShown = false
    /// The diagnostics panel's lines (ThreeRT for iPhone, Settings → Diagnostics).
    @Published var diagnostics: [String] = []
}

func json(_ object: Any) -> String {
    guard let data = try? JSONSerialization.data(withJSONObject: object, options: [.fragmentsAllowed]) else { return "{}" }
    return String(decoding: data, as: UTF8.self)
}

extension Notification.Name {
    static let pagePresented = Notification.Name("ThreeRT.pagePresented")
}

/// What the HUD asks for. A web view asks for https addresses itself. So the HUD's document is in another scheme, and the app
/// answers there: with the style sheets, pictures and fonts that the page names from its own place, which in an app that
/// carries its game are nowhere else, and with what the page's 2D canvases show (runtime/dom/canvases.ts).
final class CarriedFiles: NSObject, WKURLSchemeHandler {
    static let scheme = "threert-game"
    private let resources: Resources
    private var next = 0, open: [ObjectIdentifier: Int] = [:]
    init(_ resources: Resources) { self.resources = resources }

    /// What the page says, or its own address, with the files of the app in this scheme.
    static func point(_ said: String, _ page: URL) -> String {
        guard let host = page.host else { return said }
        return said.replacingOccurrences(of: "https://\(host)/", with: "\(scheme)://\(host)/")
    }

    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        guard let asked = task.request.url, var parts = URLComponents(url: asked, resolvingAgainstBaseURL: true) else { return task.didFailWithError(URLError(.badURL)) }
        next += 1
        let id = -next, key = ObjectIdentifier(task)
        open[key] = id
        func answer(_ data: Data?, _ response: URLResponse?) {
            guard open[key] == id else { return }
            open[key] = nil
            guard let data, let response else { return task.didFailWithError(URLError(.fileDoesNotExist)) }
            task.didReceive(response)
            task.didReceive(data)
            task.didFinish()
        }
        if parts.path.hasPrefix("/.canvas/") {
            return CarriedFiles.pixels(UInt32(asked.lastPathComponent) ?? 0) { data in
                answer(data, HTTPURLResponse(url: asked, statusCode: 200, httpVersion: nil, headerFields: ["Cache-Control": "no-store"]))
            }
        }
        parts.scheme = "https"
        resources.fetch(id: id, method: "GET", url: parts.url?.absoluteString ?? "") { event, data in
            answer(event["status"] as? Int == 200 ? data : nil,
                   URLResponse(url: asked, mimeType: event["mime"] as? String, expectedContentLength: data?.count ?? 0, textEncodingName: nil))
        }
    }
    /// The page's thread has the canvases, and another one draws on them. `done` runs on the main thread.
    private static func pixels(_ canvas: UInt32, done: @escaping (Data) -> Void) {
        final class Asked { let done: (Data) -> Void; init(_ done: @escaping (Data) -> Void) { self.done = done } }
        PageThread.shared.post {
            threert_canvas(canvas, { asked, pixels, length in
                let asked = Unmanaged<Asked>.fromOpaque(asked!).takeRetainedValue(), data = Data(bytes: pixels!, count: length)
                DispatchQueue.main.async { asked.done(data) }
            }, Unmanaged.passRetained(Asked(done)).toOpaque())
        }
    }
    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) { open[ObjectIdentifier(task)] = nil }
}

extension HUDView {
    /// The HUD's document, with its script alone.
    static func document(_ script: String) -> String {
        let nonce = UUID().uuidString.replacingOccurrences(of: "-", with: ""), files = "https: \(CarriedFiles.scheme):"
        return "<html><head><meta name='viewport' content='width=960,user-scalable=no'>"
            + "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; img-src \(files) data: blob:; style-src 'unsafe-inline' \(files); font-src \(files) data:; connect-src \(CarriedFiles.scheme):; script-src 'nonce-\(nonce)'; base-uri 'none'\">"
            + "<style>html,body{margin:0;background:transparent}</style>"
            + "</head><body><script nonce='\(nonce)'>\(script)</script></body></html>"
    }

    /// Blocks every request outside the title's hosts (Resources.allowed in spirit; CSP already limits schemes).
    static func rules(for scope: Resources.Scope, done: @escaping (WKContentRuleList?) -> Void) {
        let hosts: [String]
        switch scope {
        case .hosted(let base): hosts = [base.host ?? "", "cdn.meshy.ai"]
        case .package(let origin, _): hosts = [origin.host ?? ""]
        }
        var list: [[String: Any]] = [["trigger": ["url-filter": ".*"], "action": ["type": "block"]]]
        for host in hosts where !host.isEmpty {
            let escaped = NSRegularExpression.escapedPattern(for: host)
            list.append(["trigger": ["url-filter": "^https://\(escaped)/"], "action": ["type": "ignore-previous-rules"]])
        }
        for scheme in ["data:", "blob:", "about:", "threert-game:"] {
            list.append(["trigger": ["url-filter": "^\(scheme)"], "action": ["type": "ignore-previous-rules"]])
        }
        let id = "hud-" + hosts.joined(separator: ",")
        WKContentRuleListStore.default().compileContentRuleList(forIdentifier: id, encodedContentRuleList: json(list)) { rules, error in
            if let error { NSLog("ThreeRT HUD rules: %@", error.localizedDescription) }
            done(rules)
        }
    }
}
