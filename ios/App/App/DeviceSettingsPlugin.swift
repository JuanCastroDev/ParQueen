import Capacitor
import FirebaseCore
import FirebaseMessaging
import UIKit

/// Narrow device requests with no input from the page: open ParQueen's own page in Settings,
/// report which of three known maps apps are installed, and delete this phone's push token.
@objc(DeviceSettingsPlugin)
public class DeviceSettingsPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "DeviceSettingsPlugin"
    public let jsName = "DeviceSettings"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "openAppSettings", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getMapApps", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "resetPushToken", returnType: CAPPluginReturnPromise),
    ]

    @objc func openAppSettings(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard let url = URL(string: UIApplication.openSettingsURLString) else {
                call.reject("Settings are not available.")
                return
            }
            UIApplication.shared.open(url, options: [:]) { opened in
                if opened {
                    call.resolve()
                } else {
                    call.reject("Settings are not available.")
                }
            }
        }
    }

    /// PushNotifications.unregister() leaves the Firebase token in place on iPhone. Deleting it gives the
    /// next account on this phone a new one, so it cannot receive the previous account's alerts.
    @objc func resetPushToken(_ call: CAPPluginCall) {
        guard FirebaseApp.app() != nil else {
            call.resolve()
            return
        }
        Messaging.messaging().deleteToken { error in
            if error != nil {
                call.reject("Push token was not deleted.")
            } else {
                call.resolve()
            }
        }
    }

    /// Schemes must also be listed under LSApplicationQueriesSchemes in Info.plist.
    @objc func getMapApps(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            let installed: (String) -> Bool = { scheme in
                guard let url = URL(string: "\(scheme)://") else { return false }
                return UIApplication.shared.canOpenURL(url)
            }
            call.resolve([
                "google": installed("comgooglemaps"),
                "waze": installed("waze"),
                "apple": installed("maps"),
            ])
        }
    }
}
