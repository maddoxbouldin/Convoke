import CoreGraphics
import Vision

extension Invitation {
  /// Decode an upright frame locally. Provide one QR at a time and discard the frame.
  /// Call away from the main actor. This never opens the URL or initiates a connection.
  public init(qrImage image: CGImage) throws {
    let request = VNDetectBarcodesRequest()
    request.symbologies = [.qr]
    do { try VNImageRequestHandler(cgImage: image, options: [:]).perform([request]) } catch {
      throw ConnectionError.invalidInvitation
    }
    guard let codes = request.results, codes.count == 1,
      let value = codes.first?.payloadStringValue
    else { throw ConnectionError.invalidInvitation }
    try self.init(value)
  }
}
