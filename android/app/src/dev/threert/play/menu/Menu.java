package dev.threert.play.menu;

import android.app.Activity;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.hardware.display.DisplayManager;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;
import android.util.Log;
import android.view.Display;
import android.view.InputDevice;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.View;
import java.util.*;
import org.json.*;

/**
 * The game menu: one native menu for every handheld, hosted where it fits.
 *
 * <ul>
 * <li>On a dual-screen handheld (Retroid Pocket Duo, AYN Thor) it lives on the
 * second screen: always visible, always touchable. In the library it holds
 * the list of titles and the main screen shows the selected one, so the
 * D-pad means one thing on both screens ({@link #libraryStep}).</li>
 * <li>On a single screen it is a side sheet over the game, opened by Back,
 * L3, the menu button or the handle in the corner. In the library, L3, the
 * menu button or the ThreeRT mark opens it on Sources and Settings.</li>
 * </ul>
 *
 * Either way the same pages appear (touchpad or keys, controls, performance,
 * console; in-app creation tools join them later) and the controller can
 * drive them: Back, L3 or the menu button hands the controller to the menu,
 * B gives it back to the game. Nothing here requires a game change: input
 * reaches the game as ordinary DOM events (android/runtime/companion.ts).
 *
 * Threading: every method runs on the UI thread except {@link #frame} and
 * {@link #source}, which are safe from any thread and never block.
 */
public final class Menu implements DisplayManager.DisplayListener {
    static final String TAG = "ThreeRT.menu";

    /** What the shell offers the menu. Implemented by the Activity. */
    public interface Host {
        /** Delivers an event to the running guest realm (library or game). */
        void send(JSONObject event);
        /** "library", "restart", "pause" or "resume". */
        void command(String action);
        /** The menu took the controller: release whatever the game holds. */
        void grab();
    }

    final Activity activity;
    final Host host;
    final Handler ui = new Handler(Looper.getMainLooper());
    final DisplayManager displays;
    final Cursor cursor;
    final Sheet sheet;
    private SecondScreen screen;
    private boolean resumed, enabled = true, engaged;
    /** The layout the library guest was last told: true once it shows the selected title beside the second screen's list. */
    private boolean libraryDual;
    private final Set<Integer> swallow = new HashSet<>();
    private int stickX, stickY;

    // Model. Hosts are torn down and rebuilt (display unplugged, app
    // backgrounded) and always repopulated from here.
    enum Mode { NONE, LIBRARY, LOADING, PLAYING, ENDED }
    Mode mode = Mode.NONE;
    Catalog catalog = new Catalog(null);
    JSONObject focus = new JSONObject(), session;
    String stage = "", endHeading = "", endDetail = "";
    boolean endFailure, paused;
    final LinkedHashSet<String> keys = new LinkedHashSet<>();
    final Console console = new Console(400);
    boolean pointerLock;
    final Stats stats = new Stats();
    /** A packaged game (threert build): there is no library, and leaving quits the app. */
    public boolean app;

    public Menu(Activity activity, Host host) {
        this.activity = activity;
        this.host = host;
        displays = activity.getSystemService(DisplayManager.class);
        cursor = new Cursor(activity);
        sheet = new Sheet(this);
        enabled = activity.getSharedPreferences("menu", Activity.MODE_PRIVATE).getBoolean("secondScreen", true);
        if (displays != null) displays.registerDisplayListener(this, ui);
    }

    /** "--es dual off" keeps the menu on the main screen even with a second
     * screen attached, "--es dual on" moves it back. The choice persists. */
    public void intent(android.content.Intent intent) {
        String flag = intent == null ? null : intent.getStringExtra("dual");
        if (!"on".equals(flag) && !"off".equals(flag)) return;
        activity.getSharedPreferences("menu", Activity.MODE_PRIVATE).edit().putBoolean("secondScreen", flag.equals("on")).apply();
        enabled = flag.equals("on");
        sync();
    }

    /** The main screen's pointer layer. Place it over the game viewport; it never takes input. */
    public View cursorLayer() { return cursor; }

    /** The main screen's menu layer: the side sheet, its handle and hints.
     * Place it over the whole window, above the cursor; it passes touches through. */
    public View overlayLayer() { return sheet.layer; }

    /** Whether the menu sits on a second screen right now. */
    public boolean docked() { return screen != null; }

    private Display target() {
        if (displays == null) return null;
        // A presentation display that is not the Activity's own. Retroid and
        // AYN expose the lower panel as a built-in display with FLAG_PRESENTATION.
        Display own = activity.getWindowManager().getDefaultDisplay();
        for (Display d : displays.getDisplays(DisplayManager.DISPLAY_CATEGORY_PRESENTATION)) {
            if (d.getDisplayId() != own.getDisplayId() && d.isValid() && d.getState() != Display.STATE_OFF) return d;
        }
        return null;
    }

    private void sync() {
        Display d = resumed && enabled ? target() : null;
        if (screen != null && (d == null || screen.getDisplay().getDisplayId() != d.getDisplayId())) {
            screen.dismiss();
            screen = null;
            engage(false);
        }
        if (d != null && screen == null) {
            try {
                screen = new SecondScreen(this, d);
                screen.show();
                sheet.close(false);
                screen.view.render();
            } catch (RuntimeException e) {
                // WindowManager.InvalidDisplayException and friends: a panel
                // that went away between the query and the window.
                Log.w(TAG, "Second screen unavailable", e);
                screen = null;
            }
        }
        sheet.sync();
        // The library lays out for the screens it has. Only while resumed: pausing
        // dismisses the second screen for a moment, and the library is hidden then.
        if (resumed && mode == Mode.LIBRARY && libraryDual != (screen != null)) {
            libraryDual = screen != null;
            host.send(json("layout", "dual", libraryDual));
        }
    }

    /** Whether the menu will sit on a second screen. Asked before the library boots, while the
     * Activity is still starting; {@link #sync} tells the library when it changes. */
    public boolean dualScreen() {
        libraryDual = enabled && target() != null;
        return libraryDual;
    }

    public void resume() { resumed = true; sync(); }
    public void pause() { resumed = false; engage(false); sync(); cursor.hide(true); }
    public void destroy() {
        resumed = false;
        sync();
        if (displays != null) displays.unregisterDisplayListener(this);
    }

    @Override public void onDisplayAdded(int id) { sync(); }
    @Override public void onDisplayRemoved(int id) { sync(); }
    @Override public void onDisplayChanged(int id) { sync(); }

    /** The views that show the menu now: the second screen's, the sheet's or both. */
    List<MenuView> views() {
        List<MenuView> out = new ArrayList<>(2);
        if (screen != null && screen.view != null) out.add(screen.view);
        if (sheet.view != null) out.add(sheet.view);
        return out;
    }

    private void render() { for (MenuView v : views()) v.render(); sheet.sync(); }

    // ---- Shell state ------------------------------------------------------

    public void catalog(JSONObject json) {
        Catalog next = new Catalog(json, hiddenSources());
        next.caps = catalog.caps;
        next.mode = catalog.mode;
        catalog = next;
    }

    // ---- Input (android/INPUT.md) ------------------------------------------------

    /** Whether the menu will sit on a second screen, without telling the library. */
    public boolean auxiliary() { return enabled && target() != null; }

    /** The input mode the user chose in Settings, or null for the device's default. */
    public String inputPreference() {
        return activity.getSharedPreferences("menu", Activity.MODE_PRIVATE).getString("inputMode", null);
    }

    /** Settings: play by controller or by touch on a device that has both. */
    void setInputPreference(String mode) {
        activity.getSharedPreferences("menu", Activity.MODE_PRIVATE).edit().putString("inputMode", mode).apply();
        host.command("input");
    }

    /** The device's capabilities or input mode changed (a controller came or went, or Settings). */
    public void input(Set<String> caps, String mode) {
        catalog.caps = new LinkedHashSet<>(caps);
        catalog.mode = mode;
        for (MenuView v : views()) v.inputChanged();
        sheet.sync();
    }

    /** The modes this device offers, controller first. */
    List<String> inputModes() { return dev.threert.play.Admission.modes(catalog.caps); }

    boolean touchMode() { return dev.threert.play.Admission.TOUCH.equals(catalog.mode); }

    /** The catalog for the library guest: the titles of the sources the user shows. */
    public JSONObject libraryCatalog() { return catalog.shown(); }

    private Set<String> hiddenSources() {
        return new HashSet<>(activity.getSharedPreferences("menu", Activity.MODE_PRIVATE)
            .getStringSet("hiddenSources", Collections.emptySet()));
    }

    /** Shows or hides a source's titles on both screens. The last shown source stays. */
    void showSource(String id, boolean on) {
        Set<String> hidden = new HashSet<>(catalog.hidden);
        if (on) hidden.remove(id);
        else {
            hidden.add(id);
            boolean any = false;
            for (Catalog.Source s : catalog.sources) any |= !hidden.contains(s.id()) && catalog.count(s.id()) > 0;
            if (!any) return;
        }
        setHidden(hidden);
    }

    /** Back to the sources the app ships with: every source shown. */
    void restoreSources() { setHidden(Collections.emptySet()); }

    private void setHidden(Set<String> hidden) {
        if (hidden.equals(catalog.hidden)) return;
        activity.getSharedPreferences("menu", Activity.MODE_PRIVATE).edit().putStringSet("hiddenSources", new HashSet<>(hidden)).apply();
        String slug = focus.optString("slug");
        catalog.hide(hidden);
        int index = catalog.indexOf(slug);
        if (index < 0) index = 0;
        JSONObject game = catalog.game(index);
        slug = game == null ? "" : game.optString("slug");
        try {
            focus = new JSONObject(focus.toString()).put("index", index).put("slug", slug);
        } catch (JSONException ignored) {}
        if (mode == Mode.LIBRARY) host.send(json("catalog", "catalog", catalog.shown(), "selected", slug));
        for (MenuView v : views()) v.catalogChanged();
    }

    /** Titles the library guest should paint a cover for; empty once all have one. */
    public JSONArray missingCovers() { return catalog.missingCovers(); }

    /** A cover print from the library guest: a base64 image, the same art as its tile. */
    public void cover(String slug, String image) {
        Bitmap art;
        try {
            byte[] bytes = Base64.decode(image, Base64.DEFAULT);
            art = BitmapFactory.decodeByteArray(bytes, 0, bytes.length);
        } catch (IllegalArgumentException e) { return; }
        if (art == null) return;
        art.prepareToDraw();
        catalog.cover(slug, art);
        for (MenuView v : views()) v.coversChanged();
    }

    public void library(JSONObject state) {
        if (state != null) focus = state;
        mode = Mode.LIBRARY;
        session = null;
        paused = false;
        engage(false);
        sheet.close(false);
        resetSession();
        render();
        // Hold key focus on the menu's layer, as the menu does when it takes the
        // controller. With nothing focused, Android spends the first D-pad press
        // after a touch on leaving touch mode, and the library misses it.
        sheet.layer.requestFocus();
    }

    /** The library guest reports its selection and settings after each change. */
    public void focus(JSONObject state) {
        focus = state;
        if (mode == Mode.LIBRARY) for (MenuView v : views()) v.focus();
    }

    public void session(JSONObject boot) {
        session = boot;
        sheet.close(false);
        engage(false);
        mode = Mode.LOADING;
        stage = "Starting runtime";
        paused = false;
        resetSession();
        render();
    }

    public void stage(String message) {
        if (mode != Mode.LOADING || message == null) return;
        String title = session == null ? "" : session.optString("title");
        stage = message.startsWith(title + "   ·   ") ? message.substring(title.length() + 7) : message;
        for (MenuView v : views()) v.stage();
    }

    public void started() {
        if (mode != Mode.LOADING) return;
        mode = Mode.PLAYING;
        for (MenuView v : views()) v.started();
        sheet.sync();
    }

    public void ended(String heading, String detail, boolean failure) {
        if (mode == Mode.LIBRARY || mode == Mode.NONE) return;
        mode = Mode.ENDED;
        endHeading = heading;
        endDetail = detail == null ? "" : detail;
        endFailure = failure;
        if (failure) console.add("error", heading + ": " + endDetail);
        cursor.hide(true);
        sheet.close(true);
        engage(false);
        render();
    }

    /** The Activity paused or resumed the game for the menu's Pause button. */
    public void paused(boolean value) {
        paused = value;
        for (MenuView v : views()) v.actions();
    }

    private void resetSession() {
        keys.clear();
        console.clear();
        pointerLock = false;
        stats.reset();
        cursor.reset();
    }

    JSONObject game() { return session == null ? null : session.optJSONObject("game"); }

    /** Messages a game realm posts with type "companion". */
    public void guest(JSONObject msg) {
        if (mode != Mode.LOADING && mode != Mode.PLAYING) return;
        if (msg.has("console")) {
            JSONArray lines = msg.optJSONArray("console");
            for (int i = 0; lines != null && i < lines.length(); i++) {
                JSONArray l = lines.optJSONArray(i);
                if (l != null) console.add(l.optString(0, "log"), l.optString(1));
            }
            int dropped = msg.optInt("dropped");
            if (dropped > 0) console.add("info", dropped + " more lines not shown");
            for (MenuView v : views()) v.consoleChanged();
        }
        if (msg.has("pointerLock")) {
            pointerLock = msg.optBoolean("pointerLock");
            if (pointerLock) cursor.hide(false);
            for (MenuView v : views()) v.pointerLockChanged();
        }
        if (msg.has("keys")) addKeys(msg.optJSONArray("keys"));
    }

    private void addKeys(JSONArray list) {
        boolean changed = false;
        Set<String> mapped = mappedKeys();
        for (int i = 0; list != null && i < list.length(); i++) {
            String k = list.optString(i);
            if (Theme.isKey(k) && !mapped.contains(k) && keys.size() < 18) changed |= keys.add(k);
        }
        if (changed) for (MenuView v : views()) v.keysChanged();
    }

    /** Keys the controller profile already sends: no keycap needed for them. */
    Set<String> mappedKeys() {
        HashSet<String> out = new HashSet<>();
        JSONObject game = game(), controls = game == null ? null : game.optJSONObject("controls");
        if (controls == null) return out;
        for (Iterator<String> it = controls.keys(); it.hasNext(); ) {
            String button = it.next(), value = controls.optString(button);
            if (button.equals("stick") || button.equals("aim")) {
                if (value.equals("wasd")) out.addAll(List.of("KeyW", "KeyA", "KeyS", "KeyD"));
                if (value.equals("arrows")) out.addAll(List.of("ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"));
            } else out.add(value);
        }
        return out;
    }

    /** Executable source fetched for the session (any thread). Scans it for
     * keyboard codes so keys without a controller binding get a keycap. */
    public void source(String url, byte[] body) {
        if (body == null || body.length < 64) return;
        String lower = url == null ? "" : url.toLowerCase(Locale.ROOT);
        // Shared engine modules list every key of every bundled control
        // scheme. Only the app's own code tells which keys it reads.
        if (lower.contains("/three.") || lower.contains("three.module") || lower.contains("/addons/")
                || lower.contains("/jsm/") || lower.contains("node_modules")) return;
        JSONObject session = this.session;
        List<String> found = KeyScan.scan(body);
        if (found.isEmpty()) return;
        ui.post(() -> {
            if (this.session != session) return;
            addKeys(new JSONArray(found));
        });
    }

    /** Render-thread frame sample: never blocks, never allocates. */
    public void frame(long vsync, long[] s, int height, int thermal) {
        stats.add(vsync, s[0] != 0, s[3], s[11], height, thermal);
    }

    // ---- Talking to the guests ---------------------------------------------------

    void sendGuest(Object... fields) { host.send(json("companion", fields)); }

    /** Changes a library setting the main screen's library owns. */
    void librarySet(Object... fields) {
        if (mode == Mode.LIBRARY) host.send(json("set", fields));
    }

    /** Presses a library button (Play is A, Benchmark is Y), as the controller would. */
    void libraryButton(String code) {
        if (mode != Mode.LIBRARY) return;
        host.send(json("button", "code", code, "down", true));
        host.send(json("button", "code", code, "down", false));
    }

    private static JSONObject json(String type, Object... fields) {
        JSONObject e = new JSONObject();
        try {
            e.put("type", type);
            for (int i = 0; i + 1 < fields.length; i += 2) e.put((String) fields[i], fields[i + 1]);
        } catch (JSONException ignored) {}
        return e;
    }

    // ---- The controller ------------------------------------------------------------

    /** Back, L3 or the menu button in a game; L3, the menu button or the mark in the
     * library. Opens the menu, or hands the second screen the controller. False
     * when there is no menu to open. */
    public boolean summon() {
        boolean library = mode == Mode.LIBRARY;
        if (!library && mode != Mode.LOADING && mode != Mode.PLAYING) return false;
        if (screen != null) {
            engage(!engaged);
            if (engaged) sheet.toast("Controller on the lower screen  ·  B returns to " + (library ? "the library" : "the game"));
        } else if (sheet.open) sheet.close(true);
        else sheet.show();
        return true;
    }

    /**
     * A direction pressed in the library on a dual-screen handheld. The second
     * screen holds the only list of titles, so the D-pad follows its layout:
     * up and down step through the list, left and right through the source
     * filter above it. The main screen shows whatever the list selects. True
     * when the list took the direction (press and release alike).
     */
    public boolean libraryStep(String code, boolean down) {
        if (mode != Mode.LIBRARY || screen == null || screen.view == null || engaged) return false;
        int dx = code.equals("left") ? -1 : code.equals("right") ? 1 : 0;
        int dy = code.equals("up") ? -1 : code.equals("down") ? 1 : 0;
        if (dx == 0 && dy == 0) return false;
        // While a title opens, the library ignores selections; so does the list.
        if (down && !focus.optBoolean("busy")) screen.view.libraryStep(dx, dy);
        return true;
    }

    /** Closes the sheet, or gives the controller back to the game. */
    void dismiss() {
        if (sheet.open) sheet.close(true);
        else engage(false);
    }

    void engage(boolean on) {
        if (engaged == on) return;
        engaged = on;
        if (on) host.grab();
        stickX = stickY = 0;
        MenuView v = engagedView();
        for (MenuView m : views()) m.nav.activate(on && m == v);
    }

    private MenuView engagedView() { return screen != null ? screen.view : sheet.view; }

    /** Routes a key to the menu while it holds the controller. Call first from dispatchKeyEvent. */
    public boolean key(KeyEvent e) {
        int k = e.getKeyCode();
        if (e.getAction() == KeyEvent.ACTION_UP && swallow.remove(k)) return true;
        if (!engaged) return false;
        if (k == KeyEvent.KEYCODE_VOLUME_UP || k == KeyEvent.KEYCODE_VOLUME_DOWN || k == KeyEvent.KEYCODE_VOLUME_MUTE) return false;
        if (e.getAction() != KeyEvent.ACTION_DOWN) return true;
        swallow.add(k);
        MenuView v = engagedView();
        if (v == null) return true;
        boolean first = e.getRepeatCount() == 0;
        switch (k) {
            case KeyEvent.KEYCODE_DPAD_UP -> v.nav.move(0, -1);
            case KeyEvent.KEYCODE_DPAD_DOWN -> v.nav.move(0, 1);
            case KeyEvent.KEYCODE_DPAD_LEFT -> v.nav.move(-1, 0);
            case KeyEvent.KEYCODE_DPAD_RIGHT -> v.nav.move(1, 0);
            case KeyEvent.KEYCODE_TAB -> v.nav.move(0, e.isShiftPressed() ? -1 : 1);
            case KeyEvent.KEYCODE_BUTTON_A, KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER,
                 KeyEvent.KEYCODE_DPAD_CENTER, KeyEvent.KEYCODE_SPACE -> { if (first) v.nav.press(); }
            case KeyEvent.KEYCODE_BUTTON_L1 -> { if (first) v.cycle(-1); }
            case KeyEvent.KEYCODE_BUTTON_R1 -> { if (first) v.cycle(1); }
            case KeyEvent.KEYCODE_BUTTON_B, KeyEvent.KEYCODE_ESCAPE, KeyEvent.KEYCODE_BACK, KeyEvent.KEYCODE_BUTTON_MODE,
                 KeyEvent.KEYCODE_BUTTON_THUMBL, KeyEvent.KEYCODE_MENU, KeyEvent.KEYCODE_BUTTON_START -> { if (first) dismiss(); }
            default -> {}
        }
        return true;
    }

    /** Sticks and hats navigate while the menu holds the controller; the game sees none of it. */
    public boolean motion(MotionEvent e) {
        if (!engaged || !e.isFromSource(InputDevice.SOURCE_JOYSTICK)) return false;
        float hx = e.getAxisValue(MotionEvent.AXIS_HAT_X), hy = e.getAxisValue(MotionEvent.AXIS_HAT_Y);
        float sx = e.getAxisValue(MotionEvent.AXIS_X), sy = e.getAxisValue(MotionEvent.AXIS_Y);
        float x = Math.abs(hx) > .5f ? hx : sx, y = Math.abs(hy) > .5f ? hy : sy;
        int dx = Math.abs(x) > .6f && Math.abs(x) >= Math.abs(y) ? (int) Math.signum(x) : 0;
        int dy = dx == 0 && Math.abs(y) > .6f ? (int) Math.signum(y) : 0;
        // Edge-triggered: one step per push, re-armed near the centre.
        if ((dx != 0 || dy != 0) && (dx != stickX || dy != stickY)) {
            MenuView v = engagedView();
            if (v != null) v.nav.move(dx, dy);
        }
        if (dx != 0 || dy != 0 || (Math.abs(x) < .3f && Math.abs(y) < .3f)) { stickX = dx; stickY = dy; }
        return true;
    }
}
