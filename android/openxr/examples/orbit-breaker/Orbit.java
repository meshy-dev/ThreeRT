package dev.threert.orbitxr;

import android.app.Activity;
import android.os.Bundle;
import android.util.Log;
import android.view.WindowManager;
import android.widget.TextView;

// Keep the Activity available to XR_KHR_android_create_instance. No SurfaceView,
// browser, or Choreographer: the compositor owns the output and the frame clock.
public final class Orbit extends Activity {
    private static final int HAND_PERMISSION = 26;
    private native String runXR();
    private native void stopXR();
    private TextView status;
    static {
        System.loadLibrary("c++_shared");
        System.loadLibrary("jsc");
        System.loadLibrary("openxr_loader");
        System.loadLibrary("threert_openxr");
    }
    @Override protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        // The WebGPU host reads this once, before it selects the Vulkan device.
        try {
            android.system.Os.setenv("THREERT_PIPELINE_CACHE",
                new java.io.File(getCacheDir(), "threert-vk").getAbsolutePath(), false);
        } catch (android.system.ErrnoException e) {
            Log.w("ThreeRT-XR", "Pipeline cache unavailable", e);
        }
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        status = new TextView(this);
        status.setText("Orbit Breaker • Initializing OpenXR");
        setContentView(status);
        if (!dev.threert.openxr.HandTracking.requestIfNeeded(this, HAND_PERMISSION)) startPlayer();
    }
    @Override public void onRequestPermissionsResult(int code, String[] names, int[] grants) {
        super.onRequestPermissionsResult(code, names, grants);
        if (code != HAND_PERMISSION || isDestroyed() || isFinishing()) return;
        Log.i("OrbitNative", "Hand tracking permission granted=" +
                (grants.length > 0 && grants[0] == android.content.pm.PackageManager.PERMISSION_GRANTED));
        // Denial still allows controllers and gaze.
        startPlayer();
    }
    private void startPlayer() {
        new Thread(() -> {
            String result = runXR();
            runOnUiThread(() -> {
                if (isDestroyed()) return;
                if (result == null) finish();
                else { Log.e("OrbitNative", result); status.setText(result); }
            });
        }, "ThreeRT-XR").start();
    }
    @Override protected void onDestroy() {
        stopXR();
        super.onDestroy();
    }
}
