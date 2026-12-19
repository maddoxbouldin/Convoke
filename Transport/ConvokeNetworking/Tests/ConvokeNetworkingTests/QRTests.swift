import CoreImage
import CoreImage.CIFilterBuiltins
import Foundation
import Testing

@testable import ConvokeNetworking

@Test func localQR() throws {
  let generator = CIFilter.qrCodeGenerator()
  let payload =
    "https://test-only.trycloudflare.com/remote/#key=" + String(repeating: "b", count: 43)
    + "&chat=selected"
  generator.message = Data(payload.utf8)
  let qr = try #require(generator.outputImage)
  let padded = qr.composited(
    over: CIImage(color: .white).cropped(to: qr.extent.insetBy(dx: -6, dy: -6)))
  let scaled = padded.transformed(by: CGAffineTransform(scaleX: 12, y: 12))
  let image = try #require(CIContext().createCGImage(scaled, from: scaled.extent))
  let invite = try Invitation(qrImage: image)
  #expect(invite.chatID == "selected")
  #expect(invite.mode == .internet)
}
