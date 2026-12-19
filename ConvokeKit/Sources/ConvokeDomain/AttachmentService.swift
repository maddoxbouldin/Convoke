import Foundation

public enum AttachmentLimits {
    public static let maxBytes = 1_048_576
}

public protocol AttachmentService: Sendable {
    /// Send one file to a lead. Retain the operation ID if delivery is uncertain.
    func sendAttachment(_ text: String, name: String, data: Data, chatID: String, operationID: UUID) async throws
}
