import AVFoundation
import SwiftUI
import VisionKit

struct InvitationScanner: View {
    @Environment(\.dismiss) private var dismiss
    @State private var ready = false
    @State private var problem: String?
    @Binding var scanned: String?

    var body: some View {
        NavigationStack {
            Group {
                if let problem {
                    ContentUnavailableView {
                        Label("Camera unavailable", systemImage: "camera")
                    } description: {
                        Text(problem)
                    } actions: {
                        Button("Enter Link Instead") { dismiss() }
                    }
                } else if ready {
                    QRReader { result in
                        if let result {
                            scanned = result
                            dismiss()
                        } else {
                            problem = "Show one Convoke QR code at a time, or enter the link manually."
                        }
                    }
                    .accessibilityLabel("Point the camera at the QR code on your desktop.")
                } else {
                    ProgressView("Opening camera…")
                }
            }
            .navigationTitle("Scan QR Code")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
            }
        }
        .task {
            #if DEBUG && targetEnvironment(simulator)
            if ProcessInfo.processInfo.arguments.contains("-SimulateInvitationScan") {
                try? await Task.sleep(for: .milliseconds(600))
                guard !Task.isCancelled else { return }
                scanned = "https://test-pairing.trycloudflare.com/remote/#key=" + String(repeating: "X", count: 43)
                dismiss()
                return
            }
            #endif
            guard DataScannerViewController.isSupported else {
                problem = "This device can’t scan QR codes in Convoke. Paste the desktop link instead."
                return
            }
            guard await AVCaptureDevice.requestAccess(for: .video) else {
                problem = "Allow camera access for Convoke in Settings, or paste the desktop link instead."
                return
            }
            guard !Task.isCancelled else { return }
            guard DataScannerViewController.isAvailable else {
                problem = "Close other camera apps and try again, or paste the desktop link instead."
                return
            }
            ready = true
        }
    }
}

private struct QRReader: UIViewControllerRepresentable {
    let completion: (String?) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(completion) }

    func makeUIViewController(context: Context) -> DataScannerViewController {
        let scanner = DataScannerViewController(
            recognizedDataTypes: [.barcode(symbologies: [.qr])],
            recognizesMultipleItems: true, isHighFrameRateTrackingEnabled: false
        )
        scanner.delegate = context.coordinator
        do {
            try scanner.startScanning()
        } catch {
            Task { @MainActor in context.coordinator.finish(scanner, nil) }
        }
        return scanner
    }

    func updateUIViewController(_ scanner: DataScannerViewController, context: Context) {}

    static func dismantleUIViewController(_ scanner: DataScannerViewController, coordinator: Coordinator) {
        scanner.delegate = nil
        scanner.stopScanning()
        coordinator.completion = nil
    }

    final class Coordinator: DataScannerViewControllerDelegate {
        var completion: ((String?) -> Void)?

        init(_ completion: @escaping (String?) -> Void) { self.completion = completion }

        func dataScanner(_ scanner: DataScannerViewController, didAdd addedItems: [RecognizedItem],
                         allItems: [RecognizedItem]) {
            guard allItems.count == 1, case .barcode(let code) = allItems[0] else {
                return finish(scanner, nil)
            }
            finish(scanner, code.payloadStringValue)
        }

        func dataScanner(_ scanner: DataScannerViewController,
                         becameUnavailableWithError error: DataScannerViewController.ScanningUnavailable) {
            finish(scanner, nil)
        }

        func finish(_ scanner: DataScannerViewController, _ value: String?) {
            guard let completion else { return }
            self.completion = nil
            scanner.stopScanning()
            completion(value)
        }
    }
}
