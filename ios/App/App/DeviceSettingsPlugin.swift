import Capacitor
import UIKit

/// Two narrow device questions with no input from the page: open ParQueen's own page in
/// Settings, and report which of three known maps apps are installed.
@objc(DeviceSettingsPlugin)
public class DeviceSettingsPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "DeviceSettingsPlugin"
    public let jsName = "DeviceSettings"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "openAppSettings", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getMapApps", returnType: CAPPluginReturnPromise),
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
