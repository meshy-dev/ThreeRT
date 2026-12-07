import SwiftUI
import Capacitor
import WebKit
import os

public struct CapacitorView: UIViewControllerRepresentable {
    public func makeUIViewController(context: Context) -> CAPBridgeViewController {
        BenchBridgeViewController()
    }

    public func updateUIViewController(_ vc: CAPBridgeViewController, context: Context) {}
}

/// Benchmark bridge, installed before the page loads (capacitorDidLoad runs before loadWebView):
/// a document-start user script defines globalThis.__bench, whose mark(name, extra) posts to a
/// WKScriptMessageHandler. Each mark prints one line,
///   [bench] <name> <ms since process start> <json extra or {}>
/// to stdout and the unified log. Process start is sysctl(KERN_PROC_PID).p_starttime.
final class BenchBridgeViewController: CAPBridgeViewController {
    override func capacitorDidLoad() {
        super.capacitorDidLoad()
        guard let controller = webView?.configuration.userContentController else { return }
        controller.addUserScript(WKUserScript(
            source: "globalThis.__bench = { mark(name, extra) { window.webkit.messageHandlers.bench.postMessage("
                + "{ name: String(name), extra: JSON.stringify(extra === undefined ? {} : extra) }); } };",
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true))
        controller.add(BenchMarks(), name: "bench")
    }
}

private final class BenchMarks: NSObject, WKScriptMessageHandler {
    private static let processStartMs: Double = {
        var info = kinfo_proc()
        var size = MemoryLayout<kinfo_proc>.stride
        var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, getpid()]
        guard sysctl(&mib, 4, &info, &size, nil, 0) == 0, size > 0 else { return wallMs() }
        let start = info.kp_proc.p_un.__p_starttime
        return Double(start.tv_sec) * 1e3 + Double(start.tv_usec) / 1e3
    }()

    private static func wallMs() -> Double {
        var tv = timeval()
        gettimeofday(&tv, nil)
        return Double(tv.tv_sec) * 1e3 + Double(tv.tv_usec) / 1e3
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        let ms = Self.wallMs() - Self.processStartMs
        let body = message.body as? [String: Any] ?? [:]
        let name = body["name"].map { "\($0)" } ?? "?"
        let extra = body["extra"] as? String ?? "{}"
        let line = "[bench] \(name) \(String(format: "%.1f", ms)) \(extra)"
        print(line)
        fflush(stdout)
        os_log("%{public}s", line)
    }
}
