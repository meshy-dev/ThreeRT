package dev.threert.play;

import android.content.Context;
import android.media.AudioAttributes;
import android.os.VibrationEffect;
import android.os.Vibrator;
import org.json.JSONArray;
import org.json.JSONObject;

/** Shakes the handheld for a page (runtime/rumble.ts). */
final class Rumble {
    private static final AudioAttributes GAME = new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_GAME).build();
    private final Vibrator motor;

    Rumble(Context context) { motor = context.getSystemService(Vibrator.class); }

    static boolean available(Context context) {
        Vibrator motor = context.getSystemService(Vibrator.class);
        return motor != null && motor.hasVibrator();
    }

    /** pattern: milliseconds on and off, in turn, starting with on. None stops the motor. strength: 0 to 1. */
    void play(JSONObject message) {
        JSONArray pattern = message.optJSONArray("pattern");
        int strength = (int) Math.round(255 * Math.max(0, Math.min(1, message.optDouble("strength", 0))));
        int count = pattern == null || strength == 0 ? 0 : pattern.length();
        long total = 0;
        long[] times = new long[count];
        int[] levels = new int[count];
        for (int i = 0; i < count; i++) {
            total += times[i] = Math.max(0, Math.min(10_000, pattern.optLong(i)));
            levels[i] = i % 2 == 0 ? strength : 0;
        }
        if (total == 0) { stop(); return; }
        motor.vibrate(VibrationEffect.createWaveform(times, levels, -1), GAME);
    }

    void stop() { motor.cancel(); }
}
