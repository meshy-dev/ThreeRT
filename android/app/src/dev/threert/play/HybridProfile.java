package dev.threert.play;

import android.content.Intent;
import java.util.Iterator;
import org.json.JSONObject;
import static dev.threert.play.Support.*;

/**
 * How a hybrid project (threert.json "renderer": "hybrid", three-hybrid.ts) is ray traced on this device. A project's
 * `hybrid` block is written for a desktop GPU. A handheld replaces its budget and picks the methods that make a traced
 * city fit in a 30th of a second: `tracing`, the renderer options no package can ask for (webgpu/HYBRID.md).
 *
 * Measured on the AYN Thor (Adreno 740) with EdinburghRT v2 (5.1 M triangles, 290 meshes, 25 of them people), walking,
 * 1080p from 960x540: 24 to 32 ms of GPU time and about 28 ms of CPU time for a frame, day and night, with sun and lamp
 * shadows, occlusion, one bounce of light and the crowd. The camera's rays take 6 ms, the acceleration structures 2.2,
 * shadows 1.3, occlusion with the bounce 1.3, their filters 2.8, the two raster passes 7 to 8, the resolve to 1080p 2.2.
 * Material programs in a shadow ray's shader cost more than all of this: see cutoutPass and tintedShadows.
 *
 * A development build takes overrides for measuring: --es rtHeight 720, --es hybrid '{"reflections":true}' (merged
 * last) and the boot fields `tracing` and `tune` (bench/USAGE.md).
 */
final class HybridProfile {
    private HybridProfile() {}

    /** The tallest drawable a hybrid project gets here. Traced frames are smaller and resolved to this size. */
    static int height(DeviceProfile device, boolean traced) {
        return high(device) ? traced ? 1080 : 720 : 540;
    }

    private static boolean high(DeviceProfile device) {
        return device != null && device.isHigh();
    }

    /** Thousands of draws a frame: their encoding overlaps the page's scripts. A traced picture comes at one steady rate. */
    static void launch(JSONObject boot, DeviceProfile device, boolean traced) {
        put(boot, "renderWorker", true);
        // What a handheld cools away for as long as it is played, by which a game chooses the scene it loads
        // (docs/STATS.md): one with a fan twice as much as a phone.
        put(boot, "watts", high(device) ? 10 : 5);
        if (!traced) return;
        put(boot, "frameRate", 30);
        // At 120 Hz the AYN Thor starts to compose a screen 2 ms before a refresh and needs 1.5 to 2 ms: a picture made
        // that refresh or the next one by chance, and up to half of the frames stayed for three or five refreshes instead
        // of four (docs/RUNTIME.md).
        if (!boot.has("displayRate")) put(boot, "displayRate", 60);
        // Two periods and a bit from a frame's start to the screen (SteadyPace), and one on the screen. With four pictures
        // instead of five, one frame in six waited for the screen to give one back.
        put(boot, "frameLatency", 4);
        if (!boot.has("visibilityRoom")) put(boot, "visibilityRoom", true); // native/src/streams.rs
        if (!boot.has("gpuClock")) put(boot, "gpuClock", true); // GpuClock
        JSONObject tracing = json("characters", true, "visibleTriangles", true, "rayChunks", true, "nearLights", true,
            "tintedShadows", false, "cutoutPass", true, "distantRefits", 14,
            // Four pixels share the shadow rays of one of them. A ray for every pixel is four times the work here.
            "shadowRayScale", .5,
            // The view's GPU time may reach 24 ms; bloom and the page's last passes come on top. A page with more of
            // its own says so (reserveGpuTime). With 26 ms the queue was full: 97 % of EdinburghRT's frames were shown
            // in time, now 99 %. The size of the view follows, in steps from five eighths of the drawable to 720x405.
            "renderScale", .625, "targetFps", 39, "minRenderPixels", 720 * 405, "raySampling", "sobol");
        put(boot, "tracing", tracing);
        // How the light of a package's own settings is found here for less. A page that brings settings of its own knows
        // most of its light from a file (prepareStill, webgpu/HYBRID.md) and gets none of this.
        // The bounce sees each pixel of a block once in 16 frames. With the usual 12, armour in the shade was cloudy.
        if (high(device)) put(boot, "tracingLight", json("interleavedAO", true, "interleavedGI", true, "aoRadius", 1.5, "historyLength", 32));
    }

    /** The project's entry with the device's ray budget applied to its `hybrid` settings. */
    static JSONObject apply(JSONObject game, DeviceProfile device, Intent development) {
        JSONObject out = parse(game.toString());
        JSONObject hybrid = game.optJSONObject("hybrid");
        hybrid = hybrid == null ? new JSONObject() : parse(hybrid.toString());
        boolean high = high(device);
        // A format-1 package may have expanded a desktop preset into explicit
        // fields. Those take precedence over "low" in the renderer. Keep the
        // handheld budget even with those packages and optional refinements.
        out.remove("hybridV2");
        for (String key : new String[]{"renderScale", "rayScale", "shadowRayScale", "diffuseRayScale",
                "reflectionRayScale", "maxTransparentLayers", "maxTransmissionCrossings", "targetFps", "maxRenderPixels"}) {
            hybrid.remove(key);
        }
        put(hybrid, "quality", "low");
        put(hybrid, "ambientOcclusion", high);
        if (high) put(hybrid, "aoSamples", 1);
        // Both are off for the renderer's own methods, which shade every hit. interleavedGI brings the bounce.
        put(hybrid, "globalIllumination", false);
        put(hybrid, "reflections", false);
        put(hybrid, "shadowSamples", 1);
        put(hybrid, "coverageRepair", false);
        put(hybrid, "maxShadowLights", Math.min(hybrid.optInt("maxShadowLights", 4), high ? 3 : 1));
        hybrid.remove("diffuseBounces");
        hybrid.remove("reflectionBounces");
        if (development != null) {
            String extra = development.getStringExtra("hybrid");
            if (extra != null) {
                try {
                    JSONObject o = parse(extra);
                    for (Iterator<String> it = o.keys(); it.hasNext(); ) { String k = it.next(); put(hybrid, k, o.opt(k)); }
                } catch (IllegalArgumentException e) {
                    android.util.Log.w(TAG, "Ignored --es hybrid: " + e.getMessage());
                }
            }
        }
        put(out, "hybrid", hybrid);
        return out;
    }

    /** A development launch's drawable height for a hybrid project, or 0. */
    static int forcedHeight(Intent development) {
        if (development == null) return 0;
        try { return Integer.parseInt(development.getStringExtra("rtHeight")); } catch (Exception e) { return 0; }
    }
}
