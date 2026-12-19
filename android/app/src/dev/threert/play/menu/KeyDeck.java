package dev.threert.play.menu;

import android.content.Context;
import android.graphics.*;
import android.text.TextPaint;
import android.util.SparseIntArray;
import android.view.MotionEvent;
import android.view.View;
import java.util.ArrayList;
import java.util.List;
import java.util.function.BiConsumer;

/**
 * Keycaps for the keyboard keys a page reads but the controller does not
 * send. Each cap is held while touched, so several can be chorded. Caps have a
 * keyboard's travel: pressed caps drop and lose their front edge.
 */
final class KeyDeck extends View implements Nav.Target {
    final List<String> codes = new ArrayList<>();
    private List<String> labels;
    private final SparseIntArray touching = new SparseIntArray(); // pointer → cap
    private final int[] holds = new int[32];
    private final BiConsumer<String, Boolean> sink;
    private final Paint fill = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final TextPaint ink, small;
    private final float d;
    final int COLUMNS;
    private int focusCap = -1;

    KeyDeck(Context c, int columns, BiConsumer<String, Boolean> sink) {
        super(c);
        this.sink = sink;
        COLUMNS = columns;
        d = Theme.dp(c, 1);
        ink = Theme.ink(c, Theme.MEDIUM, 16, Theme.IVORY);
        small = Theme.ink(c, Theme.MEDIUM, 12.5f, Theme.IVORY);
    }

    void setLabels(List<String> labels) {
        List<String> indices = new ArrayList<>();
        for (int i = 0; i < labels.size(); i++) indices.add(String.valueOf(i));
        set(indices);
        this.labels = labels;
    }

    void set(List<String> next) {
        labels = null;
        releaseAll();
        focusCap = Math.min(focusCap, next.size() - 1);
        codes.clear();
        codes.addAll(next.subList(0, Math.min(next.size(), holds.length)));
        requestLayout();
        invalidate();
    }

    private float capH() { return 46 * d; }
    private float gap() { return 8 * d; }

    @Override protected void onMeasure(int w, int h) {
        int rows = (codes.size() + COLUMNS - 1) / COLUMNS;
        setMeasuredDimension(MeasureSpec.getSize(w), Math.round(rows * (capH() + gap())));
    }

    private int capAt(float x, float y) {
        float cw = (getWidth() + gap()) / COLUMNS;
        int col = (int) (x / cw), row = (int) (y / (capH() + gap()));
        int i = row * COLUMNS + col;
        return col >= 0 && col < COLUMNS && row >= 0 && i < codes.size() ? i : -1;
    }

    @Override public boolean onTouchEvent(MotionEvent e) {
        switch (e.getActionMasked()) {
            case MotionEvent.ACTION_DOWN, MotionEvent.ACTION_POINTER_DOWN -> {
                int i = e.getActionIndex(), cap = capAt(e.getX(i), e.getY(i));
                if (cap < 0) break;
                touching.put(e.getPointerId(i), cap);
                if (holds[cap]++ == 0) { Theme.tick(this); sink.accept(codes.get(cap), true); }
                getParent().requestDisallowInterceptTouchEvent(true);
            }
            case MotionEvent.ACTION_UP, MotionEvent.ACTION_POINTER_UP -> lift(e.getPointerId(e.getActionIndex()));
            case MotionEvent.ACTION_CANCEL -> releaseAll();
            default -> {}
        }
        invalidate();
        return true;
    }

    private void lift(int pointer) {
        int cap = touching.get(pointer, -1);
        touching.delete(pointer);
        if (cap >= 0 && cap < codes.size() && holds[cap] > 0 && --holds[cap] == 0) sink.accept(codes.get(cap), false);
    }

    // ---- Keys: the D-pad moves between caps, A taps the focused one. ----------

    @Override public void press() {
        if (focusCap < 0 || focusCap >= codes.size()) return;
        int cap = focusCap;
        String code = codes.get(cap);
        Theme.tick(this);
        if (holds[cap]++ == 0) sink.accept(code, true);
        invalidate();
        // Long enough for a page polling keys once a frame at 30 Hz to see it.
        postDelayed(() -> {
            if (cap < codes.size() && codes.get(cap).equals(code) && holds[cap] > 0 && --holds[cap] == 0) sink.accept(code, false);
            invalidate();
        }, 90);
    }

    @Override public boolean step(int dx, int dy) {
        int col = focusCap % COLUMNS, next = focusCap + dx + dy * COLUMNS;
        if (focusCap < 0 || next < 0 || next >= codes.size()) return false;
        if (dx != 0 && (col + dx < 0 || col + dx >= COLUMNS)) return false;
        focusCap = next;
        invalidate();
        return true;
    }

    @Override public void enter(int dx, int dy, RectF from) {
        if (codes.isEmpty()) return;
        if (from == null) { focusCap = 0; return; }
        float cw = (getWidth() + gap()) / COLUMNS;
        int col = Math.max(0, Math.min(COLUMNS - 1, (int) (from.centerX() / cw)));
        int rows = (codes.size() + COLUMNS - 1) / COLUMNS;
        int row = dy < 0 ? rows - 1 : dy > 0 ? 0 : Math.max(0, Math.min(rows - 1, (int) (from.centerY() / (capH() + gap()))));
        if (dx > 0) col = 0;
        if (dx < 0) col = COLUMNS - 1;
        focusCap = Math.min(codes.size() - 1, row * COLUMNS + col);
    }

    @Override public void part(RectF out) {
        int i = Math.max(0, Math.min(focusCap, codes.size() - 1));
        float cw = (getWidth() + gap()) / COLUMNS - gap();
        float x = (i % COLUMNS) * (cw + gap()), y = (i / COLUMNS) * (capH() + gap());
        out.set(x, y, x + cw, y + capH());
    }

    @Override public float radius(Context c) { return 10 * d; }
    @Override public boolean focusable() { return !codes.isEmpty(); }

    void releaseAll() {
        for (int i = 0; i < codes.size(); i++) if (holds[i] > 0) { holds[i] = 0; sink.accept(codes.get(i), false); }
        touching.clear();
        invalidate();
    }

    @Override protected void onDraw(Canvas c) {
        float cw = (getWidth() + gap()) / COLUMNS - gap(), ch = capH(), edge = 3 * d, r = 10 * d;
        for (int i = 0; i < codes.size(); i++) {
            float x = (i % COLUMNS) * (cw + gap()), y = (i / COLUMNS) * (ch + gap());
            boolean down = holds[i] > 0;
            fill.setColor(down ? Theme.alpha(Theme.ACCENT, .35f) : 0xff0b0c0f);
            c.drawRoundRect(x, y + edge, x + cw, y + ch, r, r, fill);
            float lift = down ? edge : 0;
            fill.setColor(down ? Theme.PRESSED : Theme.RAISED);
            c.drawRoundRect(x, y + lift, x + cw, y + ch - edge + lift, r, r, fill);
            String label = labels == null ? Theme.action(codes.get(i)) : labels.get(i);
            TextPaint p = label.length() > 2 ? small : ink;
            p.setColor(down ? Theme.ACCENT : Theme.IVORY);
            float tw = Math.min(p.measureText(label), cw - 10 * d);
            Theme.line(c, p, label, x + (cw - tw) / 2, Theme.centerBaseline(p, y + lift + (ch - edge) / 2), cw - 10 * d);
        }
    }
}
