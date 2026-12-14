import Foundation
import UIKit
import AVFoundation
import Capacitor

/// Native QR scanner for Starport (Send "To" field, WalletConnect pairing).
/// JS: Capacitor.Plugins.StarportScanner.scan() -> { value: String } or reject("cancelled" | "denied" | "unavailable").
/// The camera feed never leaves the device; only the decoded text is returned to the web layer.
@objc(QRScannerPlugin)
public class QRScannerPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "QRScannerPlugin"
    public let jsName = "StarportScanner"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "scan", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "isAvailable", returnType: CAPPluginReturnPromise)
    ]

    @objc func isAvailable(_ call: CAPPluginCall) {
        call.resolve(["available": AVCaptureDevice.default(for: .video) != nil])
    }

    @objc func scan(_ call: CAPPluginCall) {
        let title = call.getString("title") ?? "Scan QR code"
        let start = { [weak self] in
            DispatchQueue.main.async {
                guard let self = self, let presenter = self.bridge?.viewController else {
                    call.reject("unavailable"); return
                }
                guard AVCaptureDevice.default(for: .video) != nil else {
                    call.reject("unavailable"); return
                }
                let vc = QRScannerViewController(title: title) { result in
                    switch result {
                    case .success(let value): call.resolve(["value": value])
                    case .failure(let err): call.reject(err.message)
                    }
                }
                vc.modalPresentationStyle = .fullScreen
                var top = presenter
                while let p = top.presentedViewController { top = p }
                top.present(vc, animated: true)
            }
        }
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized: start()
        case .notDetermined:
            AVCaptureDevice.requestAccess(for: .video) { granted in
                if granted { start() } else { call.reject("denied") }
            }
        default: call.reject("denied")
        }
    }
}

struct ScanError: Error { let message: String }

final class QRScannerViewController: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
    private let session = AVCaptureSession()
    private var preview: AVCaptureVideoPreviewLayer?
    private let completion: (Result<String, ScanError>) -> Void
    private var finished = false
    private let titleText: String

    init(title: String, completion: @escaping (Result<String, ScanError>) -> Void) {
        self.titleText = title
        self.completion = completion
        super.init(nibName: nil, bundle: nil)
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        guard let device = AVCaptureDevice.default(for: .video),
              let input = try? AVCaptureDeviceInput(device: device),
              session.canAddInput(input) else {
            finish(.failure(ScanError(message: "unavailable"))); return
        }
        session.addInput(input)
        let output = AVCaptureMetadataOutput()
        guard session.canAddOutput(output) else { finish(.failure(ScanError(message: "unavailable"))); return }
        session.addOutput(output)
        output.setMetadataObjectsDelegate(self, queue: .main)
        output.metadataObjectTypes = [.qr]

        let layer = AVCaptureVideoPreviewLayer(session: session)
        layer.videoGravity = .resizeAspectFill
        layer.frame = view.bounds
        view.layer.addSublayer(layer)
        preview = layer

        let frame = UIView()
        frame.translatesAutoresizingMaskIntoConstraints = false
        frame.layer.borderColor = UIColor(red: 0.33, green: 0.84, blue: 0.93, alpha: 1).cgColor
        frame.layer.borderWidth = 3
        frame.layer.cornerRadius = 18
        view.addSubview(frame)

        let label = UILabel()
        label.translatesAutoresizingMaskIntoConstraints = false
        label.text = titleText
        label.textColor = .white
        label.font = .systemFont(ofSize: 17, weight: .semibold)
        label.textAlignment = .center
        view.addSubview(label)

        let hint = UILabel()
        hint.translatesAutoresizingMaskIntoConstraints = false
        hint.text = "Point the camera at the QR code"
        hint.textColor = UIColor(white: 1, alpha: 0.75)
        hint.font = .systemFont(ofSize: 14)
        hint.textAlignment = .center
        view.addSubview(hint)

        let cancel = UIButton(type: .system)
        cancel.translatesAutoresizingMaskIntoConstraints = false
        cancel.setTitle("Cancel", for: .normal)
        cancel.titleLabel?.font = .systemFont(ofSize: 17, weight: .semibold)
        cancel.tintColor = .white
        cancel.backgroundColor = UIColor(white: 0, alpha: 0.55)
        cancel.layer.cornerRadius = 22
        cancel.accessibilityLabel = "Cancel scanning"
        cancel.addTarget(self, action: #selector(cancelTapped), for: .touchUpInside)
        view.addSubview(cancel)

        let g = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            label.topAnchor.constraint(equalTo: g.topAnchor, constant: 20),
            label.leadingAnchor.constraint(equalTo: g.leadingAnchor, constant: 16),
            label.trailingAnchor.constraint(equalTo: g.trailingAnchor, constant: -16),
            frame.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            frame.centerYAnchor.constraint(equalTo: view.centerYAnchor),
            frame.widthAnchor.constraint(equalTo: view.widthAnchor, multiplier: 0.7),
            frame.heightAnchor.constraint(equalTo: frame.widthAnchor),
            hint.topAnchor.constraint(equalTo: frame.bottomAnchor, constant: 18),
            hint.leadingAnchor.constraint(equalTo: g.leadingAnchor, constant: 16),
            hint.trailingAnchor.constraint(equalTo: g.trailingAnchor, constant: -16),
            cancel.bottomAnchor.constraint(equalTo: g.bottomAnchor, constant: -24),
            cancel.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            cancel.widthAnchor.constraint(equalToConstant: 140),
            cancel.heightAnchor.constraint(equalToConstant: 44)
        ])
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        preview?.frame = view.bounds
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        let s = session
        DispatchQueue.global(qos: .userInitiated).async { if !s.isRunning { s.startRunning() } }
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        let s = session
        DispatchQueue.global(qos: .userInitiated).async { if s.isRunning { s.stopRunning() } }
    }

    func metadataOutput(_ output: AVCaptureMetadataOutput, didOutput metadataObjects: [AVMetadataObject], from connection: AVCaptureConnection) {
        guard !finished,
              let obj = metadataObjects.first as? AVMetadataMachineReadableCodeObject,
              let value = obj.stringValue, !value.isEmpty else { return }
        UINotificationFeedbackGenerator().notificationOccurred(.success)
        finish(.success(value))
    }

    @objc private func cancelTapped() { finish(.failure(ScanError(message: "cancelled"))) }

    private func finish(_ result: Result<String, ScanError>) {
        guard !finished else { return }
        finished = true
        let done = completion
        if presentingViewController != nil {
            dismiss(animated: true) { done(result) }
        } else {
            done(result)
        }
    }
}
