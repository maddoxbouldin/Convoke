import Foundation
import ConvokeRemote
import Vision

// Read a synthetic QR through a private pipe. Never log the image, payload or network errors.
@main
enum RelayCheck {
    static func main() async {
        var stage = "decode"
        do {
            let image = FileHandle.standardInput.readDataToEndOfFile()
            let scan = VNDetectBarcodesRequest()
            scan.symbologies = [.qr]
            try VNImageRequestHandler(data: image).perform([scan])
            guard scan.results?.count == 1, let link = scan.results?.first?.payloadStringValue else { throw Failure() }
            var flow = PairingFlow()
            flow.review(link)
            let local = CommandLine.arguments.dropFirst().first == "lan"
            flow.requestActions = true
            flow.confirm(trustedLAN: local)
            guard let attempt = flow.attempt, attempt.enableActions == !local else { throw Failure() }
            stage = "pair"
            let session = try await DesktopBridge.connect(attempt.invite, trustedLAN: local, enableActions: attempt.enableActions)
            stage = "list"
            let rows = try await session.listChats()
            guard rows.map(\.id) == ["relaycheck"] else { throw Failure() }
            if local {
                guard !(await session.capabilities.supports(.sendMessage)),
                      try await session.chat(id: "relaycheck").messages.isEmpty else { throw Failure() }
                try await session.disconnect()
                print("QR decode, LAN pairing, read and read-only check passed")
                return
            }
            stage = "send"
            try await session.send("Synthetic ping", chatID: "relaycheck", operationID: UUID())
            stage = "read"
            let result = try await session.chat(id: "relaycheck")
            guard result.messages.count == 1, result.messages.first?.text == "Synthetic ping" else { throw Failure() }
            try await session.disconnect()
            print("QR decode, HTTPS pairing, workspace list, send and read passed")
        } catch {
            print("Failed at " + stage)
            exit(1)
        }
    }

    struct Failure: Error {}
}
