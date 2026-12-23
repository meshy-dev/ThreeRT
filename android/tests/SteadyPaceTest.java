package dev.threert.play;

/** One rate on a screen with a faster one (docs/RUNTIME.md). */
final class SteadyPaceTest {
    private static final double REFRESH = 1e9 / 120;

    public static void main(String[] args) {
        SteadyPace pace = new SteadyPace(30);
        int frames = 0;
        for (int i = 0; i < 480; i++) {
            // The stamps of a real screen are a little off.
            boolean due = pace.due(stamp(i), 120);
            assert due == (i % 4 == 0) : i;
            if (due) frames++;
        }
        assert frames == 120 : frames;

        // The page was busy for two refreshes too long. The grid stays, and the next frame is due after two instead of four.
        pace = new SteadyPace(30);
        assert pace.due(stamp(0), 120);
        assert pace.due(stamp(6), 120);
        assert Math.abs(pace.slot() - stamp(4)) < REFRESH / 2 : pace.slot();
        assert !pace.due(stamp(7), 120);
        assert pace.due(stamp(8), 120);

        // Frames that stay late keep to the refreshes of a screen that is faster than it says.
        pace = new SteadyPace(30);
        double real = 1e9 / 121.3;
        assert pace.due(1_000_000_000L, 120);
        for (int i = 1; i < 200; i++) {
            assert pace.due(1_000_000_000L + Math.round((4 * i + 1) * real), 120) : i;
            double place = (pace.slot() - 1_000_000_000L) / real;
            assert Math.abs(place - 4 * i) < .05 : i + ": " + place;
        }
        pace = new SteadyPace(30);
        assert pace.due(stamp(0), 120);

        // After a pause a new grid starts where the first frame is.
        assert pace.due(stamp(400), 120);
        assert pace.slot() == stamp(400);
        assert !pace.due(stamp(401), 120);

        // Every frame asks for a time between two refreshes, 70 to 90 ms after its place on the grid.
        long wait = pace.shown(120) - pace.slot();
        assert wait > 70e6 && wait < 90e6 : wait;
        assert Math.abs(wait / REFRESH % 1 - .75) < .01 : wait / REFRESH;
        assert pace.shown(0) == 0;

        // A 60 Hz screen shows every second refresh.
        pace = new SteadyPace(30);
        for (int i = 0; i < 60; i++) assert pace.due(Math.round(i * 1e9 / 60) + 1_000_000_000L, 60) == (i % 2 == 0) : i;
        System.out.println("steady pace: ok");
    }

    private static long stamp(int i) { return 1_000_000_000L + Math.round(i * REFRESH) + (i % 3 - 1) * 60_000L; }
}
