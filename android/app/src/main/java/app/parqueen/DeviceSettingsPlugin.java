package app.parqueen;

import android.content.ActivityNotFoundException;
import android.content.ComponentName;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.provider.Settings;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.google.firebase.messaging.FirebaseMessaging;

/**
 * Narrow device requests: open ParQueen's own page in Settings, report which of three known maps
 * apps are installed, delete this phone's push token, and stop or resume showing pushes.
 * Needs no permission.
 */
@CapacitorPlugin(name = "DeviceSettings")
public class DeviceSettingsPlugin extends Plugin {
    @PluginMethod
    public void openAppSettings(PluginCall call) {
        Intent intent = new Intent(
            Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
            Uri.fromParts("package", getContext().getPackageName(), null)
        );
        try {
            getActivity().startActivity(intent);
            call.resolve();
        } catch (ActivityNotFoundException ignored) {
            call.reject("Settings are not available.");
        }
    }

    /** PushNotifications.unregister() asks for this too, but never says whether it worked. */
    @PluginMethod
    public void resetPushToken(PluginCall call) {
        // Capacitor turns an exception thrown here into a crash, so none may escape.
        try {
            FirebaseMessaging.getInstance().deleteToken().addOnCompleteListener(task -> {
                if (task.isSuccessful()) {
                    call.resolve();
                } else {
                    call.reject("Push token was not deleted.");
                }
            });
        } catch (IllegalStateException ignored) {
            call.reject("Push is not set up in this build.");
        }
    }

    /**
     * For a logged-out phone whose token could not be deleted: nothing it is sent gets shown. Works
     * with no network and survives a restart. Google Play services shows some notification messages
     * on the app's behalf, so that is turned off as well.
     */
    @PluginMethod
    public void setPushMuted(PluginCall call) {
        boolean muted = Boolean.TRUE.equals(call.getBoolean("muted", false));
        getContext().getPackageManager().setComponentEnabledSetting(
            new ComponentName(getContext(), "com.google.firebase.iid.FirebaseInstanceIdReceiver"),
            muted ? PackageManager.COMPONENT_ENABLED_STATE_DISABLED : PackageManager.COMPONENT_ENABLED_STATE_DEFAULT,
            PackageManager.DONT_KILL_APP
        );
        try {
            FirebaseMessaging.getInstance().setNotificationDelegationEnabled(!muted);
            call.resolve();
        } catch (IllegalStateException ignored) {
            call.reject("Push is not set up in this build.");
        }
    }

    @PluginMethod
    public void getMapApps(PluginCall call) {
        JSObject result = new JSObject();
        result.put("google", isInstalled("com.google.android.apps.maps"));
        result.put("waze", isInstalled("com.waze"));
        result.put("apple", false);
        call.resolve(result);
    }

    /** Visible only for the packages named in the manifest's queries element. */
    private boolean isInstalled(String packageName) {
        try {
            return getContext().getPackageManager().getApplicationInfo(packageName, 0).enabled;
        } catch (PackageManager.NameNotFoundException ignored) {
            return false;
        }
    }
}
