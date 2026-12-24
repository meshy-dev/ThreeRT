// For scripts that check a build without anybody at the Mac (cli/src/macos.ts --check, a program's own tests). They only
// work together with THREERT_DATA, which keeps the run away from the person's own files:
//
//   THREERT_DATA=<folder>    keeps everything there
//   THREERT_DRIVE=<file>     what to do, a line of JSON each, as they are added: an event to the page (key, wheel …), or
//                            {"type":"cursor","x":…,"y":…}  where the widget believes the pointer to be, in the page's pixels
//                            {"type":"click","x":…,"y":…,"drag":[dx,dy],"button":"right"}  through AppKit's event queue
//                            {"type":"text","text":…}  keys pressed one after the other
//                            {"type":"drop","files":[…]}, {"type":"scale","value":…}, {"type":"hide"}, {"type":"unhide"}, {"type":"quit"}
//   THREERT_STATE=<file>     writes how things are as JSON, four times a second
//   THREERT_LOCKED=1         behind the lock screen, where macOS calls every window covered: draws unless it is hidden,
//                            and by a timer at its full rate when the display is asleep
import AppKit

@MainActor
enum Hooks {
    nonisolated static let env = ProcessInfo.processInfo.environment
    nonisolated static let data = env["THREERT_DATA"].flatMap { $0.isEmpty ? nil : URL(fileURLWithPath: $0, isDirectory: true) }
    nonisolated static let testing = data != nil
    nonisolated static let locked = testing && env["THREERT_LOCKED"] == "1"
    /// A program's own orders (true when it knew one) and facts.
    static var act: (([String: Any]) -> Bool)?
    static var facts: (() -> [String: Any])?
    private static let begun = Date()
    private static var first: Date?

    static func start(_ widget: Widget) {
        guard testing else { return }
        _ = begun
        var done = 0, turn = 0
        Timer.scheduledTimer(withTimeInterval: 0.05, repeats: true) { _ in MainActor.assumeIsolated {
            if first == nil, widget.shown || widget.page.failure != nil { first = Date() }
            if let path = env["THREERT_DRIVE"], let text = try? String(contentsOfFile: path, encoding: .utf8) {
                let lines = text.split(separator: "\n", omittingEmptySubsequences: false).dropLast()
                for line in lines.dropFirst(done) { if let e = jsonObject(String(line)) { run(e, widget) } }
                done = lines.count
            }
            turn += 1
            if turn % 5 == 0, let path = env["THREERT_STATE"] { write(path, widget) }
        } }
    }

    private static func run(_ e: [String: Any], _ widget: Widget) {
        if act?(e) == true { return }
        let x = (e["x"] as? NSNumber)?.doubleValue ?? 0, y = (e["y"] as? NSNumber)?.doubleValue ?? 0, window = widget.window, now = ProcessInfo.processInfo.systemUptime
        switch e["type"] as? String {
        case "cursor": widget.pretended = NSPoint(x: x, y: y); widget.track()
        case "scale": widget.rescale((e["value"] as? NSNumber)?.doubleValue ?? 1)
        case "drop": widget.drop((e["files"] as? [String] ?? []).map { URL(fileURLWithPath: $0) })
        case "text":
            for c in e["text"] as? String ?? "" { for type in [NSEvent.EventType.keyDown, .keyUp] {
                // (the key code of a letter does not matter to a text field)
                if let event = NSEvent.keyEvent(with: type, location: .zero, modifierFlags: [], timestamp: now, windowNumber: window.windowNumber, context: nil, characters: String(c), charactersIgnoringModifiers: String(c), isARepeat: false, keyCode: 0) { NSApp.postEvent(event, atStart: false) }
            } }
        case "quit": NSApp.terminate(nil)
        case "hide": window.orderOut(nil); widget.looked()
        case "unhide": window.orderFrontRegardless(); widget.looked()
        case "click":
            widget.pretended = NSPoint(x: x, y: y)
            widget.track()
            let k = widget.scale, at = NSPoint(x: x * k, y: window.frame.height - y * k), right = e["button"] as? String == "right", drag = (e["drag"] as? [NSNumber])?.map(\.doubleValue) ?? []
            let along = drag.count == 2 ? (1...10).map { NSPoint(x: at.x + drag[0] * k * Double($0) / 10, y: at.y - drag[1] * k * Double($0) / 10) } : []
            let steps: [(NSEvent.EventType, NSPoint)] = [(right ? .rightMouseDown : .leftMouseDown, at)] + along.map { (.leftMouseDragged, $0) } + [(right ? .rightMouseUp : .leftMouseUp, along.last ?? at)]
            for (type, p) in steps {
                guard let event = NSEvent.mouseEvent(with: type, location: p, modifierFlags: [], timestamp: now, windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: type == .leftMouseUp ? 0 : 1) else { continue }
                NSApp.postEvent(event, atStart: false)
            }
        default: widget.page.send(e)
        }
    }

    private static func write(_ path: String, _ widget: Widget) {
        let p = widget.page.pace()
        var now: [String: Any] = ["pid": ProcessInfo.processInfo.processIdentifier, "t": first.map { Date().timeIntervalSince($0) } ?? -1, "toFirstPicture": first.map { $0.timeIntervalSince(begun) } ?? -1, "failure": widget.page.failure ?? NSNull(),
                                  "typing": widget.page.typing, "frames": p.frames, "busyMs": p.busy * 1000, "slowestMs": p.slowest * 1000, "widget": widget.facts]
        for (k, v) in facts?() ?? [:] { now[k] = v }
        if let d = try? JSONSerialization.data(withJSONObject: now, options: [.prettyPrinted, .sortedKeys]) { try? d.write(to: URL(fileURLWithPath: path), options: .atomic) }
    }
}

