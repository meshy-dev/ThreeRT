// ThreeRT for Android: the app shell around the core (libthreert.so, mobile/host).
//
// One full-screen SurfaceView (wgpu draws into its ANativeWindow over Vulkan), touches (CSS px),
// the soft keyboard through an InputConnection (IME composition included), the lifecycle, and
// threert:// links. Vsync, timers and wake-ups are the core's own (AChoreographer and the main
// ALooper, from Rust); the page, the runtime and WebGPU are the core's too.
//
// The same classes.dex is every app: what it runs is the APK's assets/app/ (app.js and its
// files), or a dev server's when opened as threert://<host>:<port>/ (ThreeRT Go).
package dev.threert;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.content.res.AssetManager;
import android.graphics.Insets;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Process;
import android.os.SystemClock;
import android.text.InputType;
import android.view.HapticFeedbackConstants;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.Surface;
import android.view.SurfaceHolder;
import android.view.SurfaceView;
import android.view.View;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.view.inputmethod.BaseInputConnection;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputConnection;
import android.view.inputmethod.InputMethodManager;

import java.util.Locale;

public final class Shell extends Activity implements SurfaceHolder.Callback {
    static {
        System.loadLibrary("threert");
    }

    // ---- the core (mobile/host/src/android.rs)
    static native boolean nativeStart(Shell shell, AssetManager assets, String config);
    static native void nativeSurface(Surface surface, int width, int height, float density, float top, float right, float bottom, float left);
    static native void nativeSurfaceLost();
    static native void nativePointer(int kind, long id, float x, float y, float pressure, int type, int button, int buttons);
    static native void nativeText(int kind, String text);
    static native void nativeKey(boolean down, String key, int mods, boolean repeat);
    static native void nativeLifecycle(int state);
    static native void nativeMemoryWarning();
    static native void nativeKeyboard(float height);
    static native void nativeOpen(String url);
    static native void nativeReload();
    static native boolean nativeIsDev();

    private Field view;
    private float density = 1;
    private final float[] insets = new float[4];
    private boolean go;
    private float keyboardHeight;

    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        Window w = getWindow();
        w.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        if (Build.VERSION.SDK_INT >= 28) w.getAttributes().layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
        w.setDecorFitsSystemWindows(false);
        density = getResources().getDisplayMetrics().density;

        view = new Field(this);
        view.getHolder().addCallback(this);
        setContentView(view);
        WindowInsetsController c = w.getInsetsController();
        if (c != null) {
            c.hide(WindowInsets.Type.systemBars());
            c.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
        }
        view.setOnApplyWindowInsetsListener((v, in) -> {
            Insets s = in.getInsetsIgnoringVisibility(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
            insets[0] = s.top / density; insets[1] = s.right / density; insets[2] = s.bottom / density; insets[3] = s.left / density;
            float ime = in.getInsets(WindowInsets.Type.ime()).bottom / density;
            if (ime != keyboardHeight) { keyboardHeight = ime; nativeKeyboard(ime); }
            return in;
        });

        Bundle meta = null;
        try {
            ApplicationInfo ai = getPackageManager().getApplicationInfo(getPackageName(), PackageManager.GET_META_DATA);
            meta = ai.metaData;
        } catch (PackageManager.NameNotFoundException ignored) {
        }
        go = meta != null && meta.getBoolean("dev.threert.go", false);
        String url = devUrl(getIntent());
        if (url == null && getIntent().getStringExtra("url") != null) url = getIntent().getStringExtra("url");
        boolean bench = getIntent().getBooleanExtra("bench", false) || (meta != null && meta.getBoolean("dev.threert.bench", false));
        int fps = meta != null ? meta.getInt("dev.threert.fps", 60) : 60;
        android.util.DisplayMetrics dm = getResources().getDisplayMetrics();
        String config = "{"
            + "\"platform\":\"android\","
            + "\"osVersion\":" + q(Build.VERSION.RELEASE) + ","
            + "\"lang\":" + q(Locale.getDefault().toLanguageTag()) + ","
            + "\"bundle\":\"asset:app\","
            + "\"runtime\":\"asset:runtime.js\","
            + "\"data\":" + q(getFilesDir().getAbsolutePath()) + ","
            + "\"url\":" + q(url == null ? "" : url) + ","
            + "\"title\":" + q(String.valueOf(getTitle())) + ","
            + "\"fps\":" + fps + ","
            + "\"bench\":" + bench + ","
            + "\"processAgeMs\":" + (SystemClock.elapsedRealtime() - Process.getStartElapsedRealtime()) + ","
            + "\"width\":" + dm.widthPixels + ",\"height\":" + dm.heightPixels + ",\"scale\":" + density
            + "}";
        nativeStart(this, getAssets(), config);
    }

    private static String q(String s) {
        StringBuilder b = new StringBuilder("\"");
        for (char ch : s.toCharArray()) {
            if (ch == '"' || ch == '\\') b.append('\\').append(ch);
            else if (ch < 0x20) b.append(String.format("\\u%04x", (int) ch));
            else b.append(ch);
        }
        return b.append('"').toString();
    }

    /** threert://192.168.1.5:8081 (the QR code `threert dev` prints) → http://192.168.1.5:8081/ */
    private static String devUrl(Intent i) {
        Uri u = i == null ? null : i.getData();
        if (u == null || !"threert".equals(u.getScheme()) || u.getHost() == null) return null;
        return "http://" + u.getHost() + (u.getPort() > 0 ? ":" + u.getPort() : "") + "/";
    }

    @Override
    protected void onNewIntent(Intent i) {
        super.onNewIntent(i);
        String url = devUrl(i);
        if (url != null) nativeOpen(url);
    }

    // ---- the surface
    @Override public void surfaceCreated(SurfaceHolder h) {}
    @Override
    public void surfaceChanged(SurfaceHolder h, int format, int width, int height) {
        nativeSurface(h.getSurface(), width, height, density, insets[0], insets[1], insets[2], insets[3]);
    }
    @Override public void surfaceDestroyed(SurfaceHolder h) { nativeSurfaceLost(); }

    // ---- the lifecycle
    @Override protected void onResume() { super.onResume(); nativeLifecycle(0); }
    @Override protected void onPause() { nativeLifecycle(1); super.onPause(); }
    @Override protected void onStop() { nativeLifecycle(2); super.onStop(); }
    @Override protected void onStart() { super.onStart(); nativeLifecycle(1); }
    @Override public void onTrimMemory(int level) { super.onTrimMemory(level); if (level >= TRIM_MEMORY_RUNNING_LOW) nativeMemoryWarning(); }

    // ---- called by the core (main thread)
    void keyboard(int kind) {
        InputMethodManager imm = (InputMethodManager) getSystemService(Context.INPUT_METHOD_SERVICE);
        if (kind < 0) {
            view.composing = false;
            imm.hideSoftInputFromWindow(view.getWindowToken(), 0);
            return;
        }
        view.kind = kind;
        view.requestFocus();
        imm.restartInput(view);
        imm.showSoftInput(view, 0);
    }
    void openUrl(String url) {
        try { startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url))); } catch (Exception ignored) {}
    }
    void haptic(int kind) {
        int c = kind == 3 ? HapticFeedbackConstants.CLOCK_TICK : kind == 4 ? HapticFeedbackConstants.CONFIRM : kind == 6 ? HapticFeedbackConstants.REJECT
            : kind == 2 ? HapticFeedbackConstants.LONG_PRESS : HapticFeedbackConstants.VIRTUAL_KEY;
        view.performHapticFeedback(c);
    }

    // ---- the dev menu: a three-finger long press, on a dev server's page or in ThreeRT Go
    private boolean menuOpen;
    void devMenu() {
        if (menuOpen || (!go && !nativeIsDev())) return;
        menuOpen = true;
        String[] items = go ? new String[] {"Reload", "Back to ThreeRT Go"} : new String[] {"Reload"};
        new AlertDialog.Builder(this).setTitle("ThreeRT").setItems(items, (d, which) -> {
            if (which == 0) nativeReload(); else nativeOpen("");
        }).setOnDismissListener(d -> menuOpen = false).show();
    }

    /** The view: touches, keys, and the soft keyboard's input connection. */
    static final class Field extends SurfaceView {
        final Shell shell;
        int kind;
        boolean composing;
        private long threeDown;

        Field(Shell s) {
            super(s);
            shell = s;
            setFocusable(true);
            setFocusableInTouchMode(true);
        }

        @Override
        public boolean onTouchEvent(MotionEvent e) {
            float d = shell.density;
            int action = e.getActionMasked();
            int type = e.getToolType(e.getActionIndex()) == MotionEvent.TOOL_TYPE_MOUSE ? 1 : e.getToolType(e.getActionIndex()) == MotionEvent.TOOL_TYPE_STYLUS ? 2 : 0;
            if (e.getPointerCount() >= 3 && action == MotionEvent.ACTION_POINTER_DOWN) threeDown = e.getEventTime();
            if (threeDown > 0 && e.getPointerCount() >= 3 && e.getEventTime() - threeDown > 600) { threeDown = 0; shell.devMenu(); }
            if (e.getPointerCount() < 3 && action != MotionEvent.ACTION_MOVE) threeDown = 0;
            switch (action) {
                case MotionEvent.ACTION_DOWN:
                case MotionEvent.ACTION_POINTER_DOWN:
                case MotionEvent.ACTION_UP:
                case MotionEvent.ACTION_POINTER_UP: {
                    int i = e.getActionIndex();
                    int kind = action == MotionEvent.ACTION_DOWN || action == MotionEvent.ACTION_POINTER_DOWN ? 0 : 2;
                    nativePointer(kind, e.getPointerId(i), e.getX(i) / d, e.getY(i) / d, e.getPressure(i), type, 0, kind == 0 ? 1 : 0);
                    break;
                }
                case MotionEvent.ACTION_MOVE:
                    for (int i = 0; i < e.getPointerCount(); i++) nativePointer(1, e.getPointerId(i), e.getX(i) / d, e.getY(i) / d, e.getPressure(i), type, 0, 1);
                    break;
                case MotionEvent.ACTION_CANCEL:
                    for (int i = 0; i < e.getPointerCount(); i++) nativePointer(3, e.getPointerId(i), e.getX(i) / d, e.getY(i) / d, 0, type, 0, 0);
                    break;
            }
            return true;
        }

        private static String keyName(int code, KeyEvent e) {
            switch (code) {
                case KeyEvent.KEYCODE_ENTER: return "Enter";
                case KeyEvent.KEYCODE_DEL: return "Backspace";
                case KeyEvent.KEYCODE_FORWARD_DEL: return "Delete";
                case KeyEvent.KEYCODE_ESCAPE: return "Escape";
                case KeyEvent.KEYCODE_TAB: return "Tab";
                case KeyEvent.KEYCODE_DPAD_LEFT: return "ArrowLeft";
                case KeyEvent.KEYCODE_DPAD_RIGHT: return "ArrowRight";
                case KeyEvent.KEYCODE_DPAD_UP: return "ArrowUp";
                case KeyEvent.KEYCODE_DPAD_DOWN: return "ArrowDown";
                case KeyEvent.KEYCODE_SPACE: return " ";
                default: {
                    int ch = e.getUnicodeChar();
                    return ch > 0 ? new String(Character.toChars(ch)) : "";
                }
            }
        }
        private static int mods(KeyEvent e) {
            return (e.isMetaPressed() ? 1 : 0) | (e.isCtrlPressed() ? 2 : 0) | (e.isAltPressed() ? 4 : 0) | (e.isShiftPressed() ? 8 : 0);
        }
        // a hardware key: keydown / keyup, and, as in a browser, the text a printable key types
        // (Backspace and Enter go the text way, which sends their key events too)
        @Override public boolean onKeyDown(int code, KeyEvent e) {
            if (code == KeyEvent.KEYCODE_BACK) return super.onKeyDown(code, e);
            if (code == KeyEvent.KEYCODE_DEL) { nativeText(3, ""); return true; }
            if (code == KeyEvent.KEYCODE_ENTER) { nativeText(4, ""); return true; }
            nativeKey(true, keyName(code, e), mods(e), e.getRepeatCount() > 0);
            int ch = e.getUnicodeChar();
            if (ch > 0 && !e.isCtrlPressed() && !e.isMetaPressed()) nativeText(0, new String(Character.toChars(ch)));
            return true;
        }
        @Override public boolean onKeyUp(int code, KeyEvent e) {
            if (code == KeyEvent.KEYCODE_BACK) return super.onKeyUp(code, e);
            if (code == KeyEvent.KEYCODE_DEL || code == KeyEvent.KEYCODE_ENTER) return true;
            nativeKey(false, keyName(code, e), mods(e), false);
            return true;
        }

        @Override public boolean onCheckIsTextEditor() { return true; }

        @Override
        public InputConnection onCreateInputConnection(EditorInfo info) {
            info.inputType = kind == 1 ? InputType.TYPE_CLASS_NUMBER | InputType.TYPE_NUMBER_FLAG_DECIMAL
                : kind == 2 ? InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI
                : kind == 3 ? InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS
                : InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS;
            info.imeOptions = EditorInfo.IME_FLAG_NO_FULLSCREEN | EditorInfo.IME_FLAG_NO_EXTRACT_UI | (kind == 4 ? EditorInfo.IME_ACTION_SEARCH : EditorInfo.IME_ACTION_DONE);
            final Field f = this;
            return new BaseInputConnection(this, false) {
                @Override public boolean commitText(CharSequence text, int pos) {
                    f.composing = false;
                    String s = text.toString();
                    String[] lines = s.split("\n", -1);
                    for (int i = 0; i < lines.length; i++) {
                        if (!lines[i].isEmpty()) nativeText(0, lines[i]);
                        if (i + 1 < lines.length) nativeText(4, "");
                    }
                    return true;
                }
                @Override public boolean setComposingText(CharSequence text, int pos) {
                    f.composing = text.length() > 0;
                    nativeText(text.length() > 0 ? 1 : 2, text.toString());
                    return true;
                }
                @Override public boolean finishComposingText() {
                    if (f.composing) { f.composing = false; nativeText(2, ""); }
                    return true;
                }
                @Override public boolean deleteSurroundingText(int before, int after) {
                    for (int i = 0; i < before; i++) nativeText(3, "");
                    return true;
                }
                @Override public boolean sendKeyEvent(KeyEvent e) {
                    if (e.getAction() == KeyEvent.ACTION_DOWN) {
                        if (e.getKeyCode() == KeyEvent.KEYCODE_DEL) { nativeText(3, ""); return true; }
                        if (e.getKeyCode() == KeyEvent.KEYCODE_ENTER) { nativeText(4, ""); return true; }
                    }
                    return super.sendKeyEvent(e);
                }
                @Override public boolean performEditorAction(int action) { nativeText(4, ""); return true; }
            };
        }
    }
}
