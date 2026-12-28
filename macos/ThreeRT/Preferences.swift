import Foundation
import SwiftUI

/// What a person sets once: kept in the app's defaults. A test run with its own data folder (THREERT_DATA, Hooks.swift)
/// reads them (launch arguments such as `-rayTracing NO` override them) but saves no change, so a scripted switch
/// never changes the person's own settings.
final class Preferences: ObservableObject {
    static let shared = Preferences()
    static let saves = ProcessInfo.processInfo.environment["THREERT_DATA"].map { $0.isEmpty } ?? true

    /// The most pixels (height) a page draws: 720, 1080, 1440, 0 for the display's own, or `automatic`.
    @Published var resolutionCap: Int { didSet { save(resolutionCap, "resolutionCap") } }
    /// Ray tracing in hybrid projects, where the GPU has ray queries (Settings › Graphics › Ray tracing, and the player's
    /// switch, which writes it): one preference for every hybrid project (docs/RAY-TRACING-SWITCH.md).
    @Published var rayTracing: Bool { didSet { save(rayTracing, "rayTracing") } }
    /// The iPhone app's diagnostics panel over a game (GPU, ray tracing state, frame rate, the page's warnings).
    @Published var diagnostics: Bool { didSet { save(diagnostics, "diagnostics") } }
    /// The iPhone app's input mode while a controller is connected (android/INPUT.md): "gamepad" (the default, as on
    /// Android) or "touch". Without a controller the phone is always in touch mode.
    @Published var controls: String { didSet { save(controls, "controls") } }
    /// The Meshy Land section of the library (three.js games from meshy.land that the Android catalog checked). Off by
    /// default: the library shows the featured project and the GitHub projects a person adds, and the Meshy Land games
    /// appear only after they turn this on (the Android handheld client shows them by default; this app does not).
    @Published var meshyLand: Bool { didSet { save(meshyLand, "meshyLand") } }

    private init() {
        let d = UserDefaults.standard
        d.register(defaults: ["resolutionCap": Preferences.defaultCap, "rayTracing": true, "controls": "gamepad"])
        resolutionCap = d.integer(forKey: "resolutionCap")
        rayTracing = d.bool(forKey: "rayTracing")
        diagnostics = d.bool(forKey: "diagnostics")
        controls = d.string(forKey: "controls") ?? "gamepad"
        meshyLand = d.bool(forKey: "meshyLand")
    }

    private func save(_ value: Any, _ key: String) {
        if Preferences.saves { UserDefaults.standard.set(value, forKey: key) }
    }

    /// The drawable height for a title: its own resolution and the setting, whichever is less. Whoever switches ray
    /// tracing on wants to see what it does, so `automatic` gives a traced picture more pixels, at whatever rate they take.
    func resolution(for launch: Launch, traced: Bool = false) -> Int {
        let cap = resolutionCap == Preferences.automatic ? (traced ? 1080 : 720) : resolutionCap > 0 ? resolutionCap : 4320
        return max(360, min(cap, launch.resolution > 0 ? launch.resolution : cap))
    }

    static let automatic = -1
    #if os(macOS)
    static let defaultCap = 1080
    static let caps: [(Int, String)] = [(720, "720p"), (1080, "1080p"), (1440, "1440p"), (0, "Display")]
    #else
    // A phone's screen is small and its GPU shares the battery: 720p without rays, unless the person asks for more.
    static let defaultCap = automatic
    static let caps: [(Int, String)] = [(automatic, "Automatic"), (540, "540p"), (720, "720p"), (1080, "1080p"), (0, "Display")]
    #endif
}
