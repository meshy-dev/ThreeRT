package dev.threert.play.menu;

import android.content.Context;
import android.graphics.*;
import android.text.Layout;
import android.text.StaticLayout;
import android.text.TextPaint;
import android.text.TextUtils;
import android.view.View;
import java.util.ArrayList;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * The controller map of the running title, built from its binding profile:
 * a "how to start" card and every button with what it does. Projects without
 * a profile read the controller themselves; the legend then explains the
 * shell's own gestures.
 */
final class Legend extends View {
    static final class Row {
        final String button, action;
        Row(String button, String action) { this.button = button; this.action = action; }
    }

    private String intro = "", hint = "";
    private final List<Row> rows = new ArrayList<>();
    private final Paint fill = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final TextPaint body, label, glyphInk, caption;
    private StaticLayout introLayout;
    private final float d;
    boolean compact;

    Legend(Context c) {
        super(c);
        d = Theme.dp(c, 1);
        body = Theme.ink(c, Theme.REGULAR, 14.5f, Theme.IVORY);
        label = Theme.ink(c, Theme.MEDIUM, 14, Theme.IVORY);
        glyphInk = Theme.ink(c, Theme.BOLD, 12, Theme.IVORY);
        caption = Theme.ink(c, Theme.BOLD, 11.5f, Theme.FAINT);
        caption.setLetterSpacing(.08f);
    }

    /** Rows for a binding profile, in the order a player reaches for them. */
    static List<Row> rows(JSONObject controls) {
        List<Row> out = new ArrayList<>();
        if (controls == null) return out;
        for (String b : new String[]{"a", "b", "x", "y", "l1", "r1", "l2", "r2", "start", "select"}) {
            String v = controls.optString(b, "");
            if (!v.isEmpty()) out.add(new Row(b, Theme.binding(v)));
        }
        String stick = controls.optString("stick", ""), aim = controls.optString("aim", "");
        if (!stick.isEmpty()) out.add(new Row("ls", switch (stick) {
            case "wasd" -> "Move  ·  W A S D";
            case "arrows" -> "Arrow keys";
            case "pointer" -> "Move the pointer";
            default -> Theme.action(stick);
        }));
        if (!aim.isEmpty()) out.add(new Row("rs", switch (aim) {
            case "relative" -> "Look around";
            case "pointer" -> "Pointer";
            case "arrows" -> "Arrow keys";
            default -> Theme.action(aim);
        }));
        StringBuilder pad = new StringBuilder();
        String[][] dirs = {{"up", "↑"}, {"down", "↓"}, {"left", "←"}, {"right", "→"}};
        for (String[] dir : dirs) {
            String v = controls.optString(dir[0], "");
            if (v.isEmpty()) continue;
            if (pad.length() > 0) pad.append("   ");
            pad.append(dir[1]).append(' ').append(Theme.action(v));
        }
        if (pad.length() > 0) out.add(new Row("dpad", pad.toString()));
        return out;
    }

    private static String normalizeGlyph(String key) {
        return switch (key.toLowerCase(java.util.Locale.ROOT)) {
            case "left stick" -> "ls";
            case "right stick" -> "rs";
            case "d-pad", "dpad" -> "dpad";
            default -> key;
        };
    }

    void set(JSONObject game) {
        rows.clear();
        JSONObject guide = game == null ? null : game.optJSONObject("guide");
        JSONArray guideRows = guide == null ? null : guide.optJSONArray("rows");
        JSONObject controls = game == null ? null : game.optJSONObject("controls");
        if (guideRows != null && guideRows.length() > 0) {
            for (int i = 0; i < guideRows.length(); i++) {
                JSONArray pair = guideRows.optJSONArray(i);
                if (pair != null && pair.length() == 2) {
                    rows.add(new Row(normalizeGlyph(pair.optString(0)), pair.optString(1)));
                }
            }
            intro = guide.optString("start", game.optString("start", ""));
            hint = guide.optString("hint", game.optString("hint", ""));
        } else if (controls != null) {
            rows.addAll(rows(controls));
            intro = game.optString("start", "");
            hint = game.optString("hint", "");
        } else {
            intro = "This project reads the controller itself. Use the touchpad for the pointer, mouse buttons and "
                + "scrolling, and the keycaps for keys it listens to.";
            hint = "";
        }
        rows.add(new Row("L3", "Game menu, as Back does"));
        introLayout = null;
        requestLayout();
        invalidate();
    }

    private StaticLayout intro(float width) {
        if (introLayout == null || introLayout.getWidth() != (int) width) {
            String text = intro.isEmpty() ? hint : intro;
            introLayout = StaticLayout.Builder.obtain(text, 0, text.length(), body, Math.max(1, (int) width))
                .setAlignment(Layout.Alignment.ALIGN_NORMAL).setLineSpacing(3 * d, 1).setMaxLines(compact ? 2 : 4)
                .setEllipsize(TextUtils.TruncateAt.END).setIncludePad(false).build();
        }
        return introLayout;
    }

    @Override protected void onMeasure(int w, int h) {
        int width = MeasureSpec.getSize(w);
        float card = intro(width - 40 * d).getHeight() + 56 * d;
        int perRow = compact ? 3 : 2;
        float grid = 36 * d + (float) Math.ceil(rows.size() / (double) perRow) * 46 * d;
        setMeasuredDimension(width, Math.round(card + grid + 8 * d));
    }

    @Override protected void onDraw(Canvas c) {
        float w = getWidth();
        StaticLayout l = intro(w - 40 * d);
        float cardH = l.getHeight() + 56 * d;
        fill.setColor(Theme.SURFACE);
        c.drawRoundRect(0, 0, w, cardH, 16 * d, 16 * d, fill);
        fill.setColor(Theme.ACCENT);
        c.drawRoundRect(0, 0, 4 * d, cardH, 2 * d, 2 * d, fill);
        c.drawText("HOW TO START", 20 * d, 26 * d, caption);
        c.save();
        c.translate(20 * d, 38 * d);
        body.setColor(Theme.IVORY);
        l.draw(c);
        c.restore();
        float y = cardH + 30 * d;
        c.drawText("CONTROLLER", 2 * d, y - 6 * d, caption);
        int perRow = compact ? 3 : 2;
        float cw = (w - (perRow - 1) * 12 * d) / perRow, gh = 26 * d;
        for (int i = 0; i < rows.size(); i++) {
            Row r = rows.get(i);
            float x = (i % perRow) * (cw + 12 * d), top = y + (i / perRow) * 46 * d;
            fill.setColor(Theme.SURFACE);
            c.drawRoundRect(x, top, x + cw, top + 40 * d, 12 * d, 12 * d, fill);
            float gw = r.button.equals("L3") ? Theme.glyph(c, getContext(), fill, glyphInk, "ls", x + 8 * d, top + 20 * d, gh)
                : Theme.glyph(c, getContext(), fill, glyphInk, r.button, x + 8 * d, top + 20 * d, gh);
            label.setColor(r.button.equals("L3") ? Theme.MUTED : Theme.IVORY);
            Theme.line(c, label, r.action, x + gw + 18 * d, Theme.centerBaseline(label, top + 20 * d), cw - gw - 26 * d);
        }
    }
}
