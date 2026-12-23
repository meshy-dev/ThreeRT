package dev.threert.play;

import android.app.Activity;
import android.app.ActivityManager;
import android.content.pm.FeatureInfo;
import android.content.pm.PackageManager;
import android.view.Display;
import java.io.BufferedReader;
import java.io.File;
import java.io.FileReader;
import org.json.JSONObject;
import static dev.threert.play.Support.*;

/** Android hardware probe producing a DeviceTier and preferred display mode. */
final class DeviceProfile {
    static final String LOW = DeviceTier.LOW, MID = DeviceTier.MID, HIGH = DeviceTier.HIGH;

    final DeviceTier spec;
    final int preferredModeId;

    DeviceProfile(DeviceTier spec, int preferredModeId) {
        this.spec = spec;
        this.preferredModeId = preferredModeId;
    }

    boolean isHigh() { return spec.isHigh(); }
    boolean tileBandwidthConstrained() { return spec.tileBandwidthConstrained(); }
    int resolutionCeiling() { return spec.resolutionCeiling(); }
    int initialHeight(GraphicsMode mode, int ceiling) { return spec.initialHeight(mode, ceiling); }
    int minNormalHeight(GraphicsMode mode, int initial) { return spec.minNormalHeight(mode, initial); }
    String presetFor(GraphicsMode mode, String configured) { return spec.presetFor(mode, configured); }

    JSONObject toJson() {
        return json(
            "tier", spec.tier,
            "soc", android.os.Build.VERSION.SDK_INT >= 31 ? android.os.Build.SOC_MODEL : "",
            "tileBandwidthConstrained", spec.tileBandwidthConstrained(),
            "ramMb", Math.round(spec.totalMemBytes / 1048576.0),
            "maxCpuKhz", spec.maxCpuKhz,
            "vulkanVersion", spec.vulkanVersion,
            "displayShortPx", spec.displayShortPx,
            "maxRefreshHz", Math.round(spec.maxRefreshHz * 100.0) / 100.0,
            "anisotropyCap", spec.anisotropyCap()
        );
    }

    /** The screen's mode at this rate and its current size, or zero. */
    static int modeAt(Display display, float hz) {
        try {
            if (display == null) return 0;
            Display.Mode current = display.getMode();
            for (Display.Mode m : display.getSupportedModes())
                if (m.getPhysicalWidth() == current.getPhysicalWidth() && m.getPhysicalHeight() == current.getPhysicalHeight()
                    && Math.abs(m.getRefreshRate() - hz) < hz * .005f) return m.getModeId();
        } catch (RuntimeException ignored) {}
        return 0;
    }

    static DeviceProfile detect(Activity activity) {
        long totalMem = 4L * DeviceTier.GIB;
        boolean lowRam = false;
        try {
            ActivityManager am = activity.getSystemService(ActivityManager.class);
            if (am != null) {
                ActivityManager.MemoryInfo info = new ActivityManager.MemoryInfo();
                am.getMemoryInfo(info);
                if (info.totalMem > 0) totalMem = info.totalMem;
                lowRam = am.isLowRamDevice();
            }
        } catch (RuntimeException ignored) {}

        int maxKhz = readMaxCpuKhz();
        int vk = readVulkanVersion(activity.getPackageManager());
        int shortPx = 1080;
        float maxHz = 60f;
        int bestModeId = 0;
        try {
            Display display = activity.getDisplay();
            if (display != null) {
                Display.Mode current = display.getMode();
                int curW = current.getPhysicalWidth(), curH = current.getPhysicalHeight();
                shortPx = Math.min(curW, curH);
                maxHz = current.getRefreshRate();
                bestModeId = current.getModeId();
                for (Display.Mode m : display.getSupportedModes()) {
                    if (m.getPhysicalWidth() == curW && m.getPhysicalHeight() == curH) {
                        float hz = m.getRefreshRate();
                        if (hz > maxHz + 0.5f && (Math.abs(hz - 120f) < 1.5f || maxHz < 118f)) {
                            maxHz = hz;
                            bestModeId = m.getModeId();
                        }
                    }
                }
            }
        } catch (RuntimeException ignored) {}

        return new DeviceProfile(
            DeviceTier.classify(totalMem, lowRam, maxKhz, vk, shortPx, maxHz),
            bestModeId
        );
    }

    private static int readMaxCpuKhz() {
        int best = 0;
        for (int i = 0; i < 16; i++) {
            File f = new File("/sys/devices/system/cpu/cpu" + i + "/cpufreq/cpuinfo_max_freq");
            if (!f.isFile()) continue;
            try (BufferedReader r = new BufferedReader(new FileReader(f))) {
                String line = r.readLine();
                if (line != null) best = Math.max(best, Integer.parseInt(line.trim()));
            } catch (Exception ignored) {}
        }
        return best;
    }

    private static int readVulkanVersion(PackageManager pm) {
        if (pm == null) return 0;
        try {
            FeatureInfo[] features = pm.getSystemAvailableFeatures();
            if (features == null) return 0;
            for (FeatureInfo f : features) {
                if (PackageManager.FEATURE_VULKAN_HARDWARE_VERSION.equals(f.name)) return f.version;
            }
        } catch (RuntimeException ignored) {}
        return 0;
    }
}
