package dev.threert.play;

/**
 * Pure hardware capability tier and adaptive quality defaults. Kept free of
 * Android framework imports so JVM tests verify every device class directly.
 */
final class DeviceTier {
    static final String LOW = "low", MID = "mid", HIGH = "high";
    static final long GIB = 1L << 30;
    static final int VULKAN_1_3 = 0x00403000;

    final String tier;
    final long totalMemBytes;
    final boolean lowRam;
    final int maxCpuKhz;
    final int vulkanVersion;
    final int displayShortPx;
    final float maxRefreshHz;

    DeviceTier(String tier, long totalMemBytes, boolean lowRam, int maxCpuKhz,
               int vulkanVersion, int displayShortPx, float maxRefreshHz) {
        this.tier = tier;
        this.totalMemBytes = totalMemBytes;
        this.lowRam = lowRam;
        this.maxCpuKhz = maxCpuKhz;
        this.vulkanVersion = vulkanVersion;
        this.displayShortPx = displayShortPx;
        this.maxRefreshHz = maxRefreshHz;
    }

    static DeviceTier classify(long totalMemBytes, boolean lowRam, int maxCpuKhz,
                               int vulkanVersion, int displayShortPx, float maxRefreshHz) {
        String tier;
        if (!lowRam && totalMemBytes >= 7L * GIB && (maxCpuKhz >= 2_600_000 || vulkanVersion >= VULKAN_1_3)) {
            tier = HIGH;
        } else if (!lowRam && (totalMemBytes >= 5_500_000_000L || maxCpuKhz >= 2_350_000)) {
            tier = MID;
        } else {
            tier = LOW;
        }
        return new DeviceTier(tier, totalMemBytes, lowRam, maxCpuKhz, vulkanVersion, displayShortPx, maxRefreshHz);
    }

    boolean isHigh() { return HIGH.equals(tier); }
    boolean isLow() { return LOW.equals(tier); }

    /** Small on-chip tile memory or narrow unified memory bus where multi-pass 64-bit RTs spill early. */
    boolean tileBandwidthConstrained() {
        return isLow() || (vulkanVersion < VULKAN_1_3 && totalMemBytes <= 4L * GIB);
    }

    int initialGpuLevel(GraphicsMode mode, int maxLevel) {
        if (maxLevel <= 0) return 0;
        int wanted = switch (tier) {
            case HIGH -> mode == GraphicsMode.PERFORMANCE ? 1 : 0;
            case MID -> mode == GraphicsMode.QUALITY ? 0 : mode == GraphicsMode.AUTO ? 1 : 2;
            default -> mode == GraphicsMode.PERFORMANCE ? maxLevel
                : mode == GraphicsMode.QUALITY ? (maxLevel >= 3 ? 2 : 1) : 2;
        };
        return Math.max(0, Math.min(maxLevel, wanted));
    }

    int initialCpuLevel(GraphicsMode mode, int maxLevel) {
        if (maxLevel <= 0) return 0;
        int wanted = switch (tier) {
            case HIGH -> 0;
            case MID -> mode == GraphicsMode.QUALITY ? 0 : 1;
            default -> mode == GraphicsMode.QUALITY ? 1 : mode == GraphicsMode.AUTO ? Math.min(2, maxLevel) : maxLevel;
        };
        return Math.max(0, Math.min(maxLevel, wanted));
    }

    int resolutionCeiling() {
        int nativeCap = displayShortPx >= 1080 ? 1080 : displayShortPx >= 900 ? 900 : 720;
        return switch (tier) {
            case HIGH -> nativeCap;
            case MID -> Math.min(900, nativeCap);
            default -> 720;
        };
    }

    int initialHeight(GraphicsMode mode, int ceiling) {
        int wanted = switch (tier) {
            case HIGH -> mode == GraphicsMode.QUALITY ? 1080 : mode == GraphicsMode.AUTO ? 900 : 720;
            case MID -> mode == GraphicsMode.QUALITY ? 720 : 540;
            default -> (lowRam || totalMemBytes <= 4L * GIB)
                ? (mode == GraphicsMode.PERFORMANCE ? 324 : 414)
                : 540;
        };
        return Math.min(wanted, ceiling);
    }

    int minNormalHeight(GraphicsMode mode, int initial) {
        int wanted = switch (tier) {
            case HIGH -> mode == GraphicsMode.QUALITY ? 720 : mode == GraphicsMode.AUTO ? 648 : 540;
            case MID -> mode == GraphicsMode.QUALITY ? 468 : 360;
            default -> 324;
        };
        return Math.min(wanted, initial);
    }

    String presetFor(GraphicsMode mode, String configured) {
        return switch (tier) {
            case HIGH -> mode == GraphicsMode.QUALITY ? "ultra" : "high";
            case MID -> mode == GraphicsMode.PERFORMANCE ? GraphicsMode.preset(configured) : "high";
            default -> GraphicsMode.preset(configured);
        };
    }

    int anisotropyCap() {
        return switch (tier) {
            case HIGH -> 8;
            case MID -> 4;
            default -> 2;
        };
    }
}
