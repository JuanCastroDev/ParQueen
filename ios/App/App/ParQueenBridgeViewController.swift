import Capacitor

class ParQueenBridgeViewController: CAPBridgeViewController {
    override func capacitorDidLoad() {
        super.capacitorDidLoad()
        bridge?.registerPluginInstance(PhoneAuthPlugin())
        bridge?.registerPluginInstance(AppCheckBridgePlugin())
        bridge?.registerPluginInstance(DeviceSettingsPlugin())
        bridge?.registerPluginInstance(AgeRangePlugin())
    }
}
