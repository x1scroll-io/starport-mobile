import UIKit
import Capacitor

/// The app's root screen. Same as Capacitor's bridge view controller, plus
/// registration of the app's own native plugins (the in-app dApp browser and the QR scanner).
class MainViewController: CAPBridgeViewController {
    override open func capacitorDidLoad() {
        bridge?.registerPluginInstance(DappBrowserPlugin())
        bridge?.registerPluginInstance(QRScannerPlugin())
    }
}
