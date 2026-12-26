package app.parqueen;

import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.provider.Settings;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Two narrow device questions with no input from the page: open ParQueen's own page in
 * Settings, and report which of three known maps apps are installed. Needs no permission.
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
