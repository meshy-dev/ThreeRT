package dev.threert.openxr;

import android.app.Activity;
import android.content.pm.PackageManager;
import android.content.pm.PermissionInfo;

/** Request only a hand permission published by the current Android runtime. */
public final class HandTracking {
    private HandTracking() {}

    public static boolean requestIfNeeded(Activity activity, int requestCode) {
        for (String name : new String[] {
                "com.picovr.permission.HAND_TRACKING",
                "com.pico.permission.HAND_TRACKING",
                "android.permission.HAND_TRACKING"
        }) {
            try {
                PermissionInfo info = activity.getPackageManager().getPermissionInfo(name, 0);
                if (info.getProtection() != PermissionInfo.PROTECTION_DANGEROUS) continue;
                if (activity.checkSelfPermission(name) == PackageManager.PERMISSION_GRANTED) return false;
                activity.requestPermissions(new String[]{name}, requestCode);
                return true;
            } catch (PackageManager.NameNotFoundException ignored) {
                // This platform does not define this permission.
            }
        }
        return false;
    }
}
