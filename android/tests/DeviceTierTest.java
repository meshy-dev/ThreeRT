package dev.threert.play;

public final class DeviceTierTest {
    public static void main(String[] args) {
        // Entry handheld (e.g. 4 GB RAM, 2.02 GHz, Vulkan 1.1, 1080p @ 60 Hz)
        DeviceTier low = DeviceTier.classify(3_900_000_000L, false, 2_016_000, 0x00401000, 1080, 60f);
        assert low.isLow();
        assert low.resolutionCeiling() == 720;
        assert low.initialHeight(GraphicsMode.AUTO, 720) == 414;
        assert low.initialHeight(GraphicsMode.PERFORMANCE, 720) == 324;
        assert low.presetFor(GraphicsMode.AUTO, "rapid").equals("rapid");
        assert low.presetFor(GraphicsMode.QUALITY, "mobile").equals("mobile");
        assert low.anisotropyCap() == 2;
        assert low.tileBandwidthConstrained();
        assert low.initialGpuLevel(GraphicsMode.AUTO, 3) == 2;
        assert low.initialGpuLevel(GraphicsMode.PERFORMANCE, 3) == 3;
        assert low.initialCpuLevel(GraphicsMode.AUTO, 2) == 2;
        assert low.initialCpuLevel(GraphicsMode.QUALITY, 2) == 1;

        // Mid-range handheld / phone (6 GB RAM, 2.45 GHz, Vulkan 1.1, 1080p @ 60 Hz)
        DeviceTier mid = DeviceTier.classify(6L * DeviceTier.GIB, false, 2_450_000, 0x00401000, 1080, 60f);
        assert DeviceTier.MID.equals(mid.tier);
        assert mid.resolutionCeiling() == 900;
        assert mid.presetFor(GraphicsMode.AUTO, "mobile").equals("high");
        assert mid.presetFor(GraphicsMode.PERFORMANCE, "rapid").equals("rapid");
        assert mid.anisotropyCap() == 4;
        assert !mid.tileBandwidthConstrained();
        assert mid.initialGpuLevel(GraphicsMode.AUTO, 3) == 1;
        assert mid.initialCpuLevel(GraphicsMode.AUTO, 2) == 1;

        // Flagship handheld (12 GB RAM, 3.19 GHz, Vulkan 1.3, 1080p @ 120 Hz)
        DeviceTier high = DeviceTier.classify(11_800_000_000L, false, 3_187_200, 0x00403000, 1080, 120f);
        assert high.isHigh();
        assert !high.tileBandwidthConstrained();
        assert high.initialGpuLevel(GraphicsMode.AUTO, 3) == 0;
        assert high.initialGpuLevel(GraphicsMode.QUALITY, 3) == 0;
        assert high.initialCpuLevel(GraphicsMode.PERFORMANCE, 2) == 0;
        assert high.resolutionCeiling() == 1080;
        assert high.initialHeight(GraphicsMode.QUALITY, 1080) == 1080;
        assert high.initialHeight(GraphicsMode.AUTO, 1080) == 900;
        assert high.initialHeight(GraphicsMode.PERFORMANCE, 1080) == 720;
        assert high.minNormalHeight(GraphicsMode.QUALITY, 1080) == 720;
        assert high.minNormalHeight(GraphicsMode.AUTO, 900) == 648;
        assert high.presetFor(GraphicsMode.QUALITY, "mobile").equals("ultra");
        assert high.presetFor(GraphicsMode.AUTO, "mobile").equals("high");
        assert high.presetFor(GraphicsMode.PERFORMANCE, "rapid").equals("high");
        assert high.anisotropyCap() == 8;

        // High-tier FrameBudget climbs to 1080p and promotes to 120 Hz on headroom,
        // and steps back 120 -> 60 Hz before dropping resolution under load.
        FrameBudget fb = new FrameBudget(1080, 900, 0, 648, true);
        assert fb.target() == 60 && fb.height() == 900;
        long t = 10_000_000_000L, tick120 = Math.round(1e9 / 120.0);
        for (int i = 0; i < 120 * 8; i++) {
            t += tick120;
            if (!fb.due(t)) continue;
            fb.frame(t, 4_500_000L, 4_000_000L, t - 1_000_000L, 0, 120f);
        }
        assert fb.height() == 1080 : "expected climb to 1080p, got " + fb.height();
        assert fb.target() == 120 : "expected 120 Hz promotion, got " + fb.target();
        for (int i = 0; i < 120 * 2; i++) {
            t += tick120;
            if (!fb.due(t)) continue;
            fb.frame(t, 9_500_000L, 9_000_000L, t - 1_000_000L, 0, 120f);
        }
        assert fb.target() == 60 && fb.height() == 1080 : "expected step back to 60 Hz at 1080p";
        System.out.println("DeviceTier tests passed");
    }
}
