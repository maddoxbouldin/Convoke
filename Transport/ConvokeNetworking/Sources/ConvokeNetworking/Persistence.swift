import CryptoKit
import Foundation

/// Transient relay verification never modifies the active Keychain record.
struct ProbeVault: CredentialStore {
  func read() -> Data? { nil }
  func save(_ data: Data) {}
  func clear() {}
}

struct Trust: Codable {
  var link: String
  let cacheKey: Data
  var issued = Set<Data>()
  var uncertain = Set<Data>()

  init(_ invitation: Invitation) {
    link = invitation.raw
    cacheKey = SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) }
  }

  func fingerprint(_ value: String) -> Data {
    Data(
      HMAC<SHA256>.authenticationCode(for: Data(value.utf8), using: SymmetricKey(data: cacheKey))
        .prefix(16))
  }
}

/// Ciphertext is disposable. Losing it forces an unconditional refresh.
struct SnapshotFile {
  let url: URL?
  func save(_ snapshot: Snapshot, key: Data) throws {
    guard let url else { return }
    try FileManager.default.createDirectory(
      at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
    let box = try AES.GCM.seal(JSONEncoder().encode(snapshot), using: SymmetricKey(data: key))
    guard let bytes = box.combined else { throw ConnectionError.storage }
    #if os(macOS)
      // Desktop test hosts can reject iOS file protection. The snapshot remains AES-GCM sealed.
      try bytes.write(to: url, options: .atomic)
    #else
      try bytes.write(to: url, options: [.atomic, .completeFileProtection])
    #endif
  }
  func read(key: Data) -> Snapshot? {
    guard let url, let bytes = try? Data(contentsOf: url),
      let box = try? AES.GCM.SealedBox(combined: bytes),
      let plain = try? AES.GCM.open(box, using: SymmetricKey(data: key))
    else { return nil }
    return try? JSONDecoder().decode(Snapshot.self, from: plain)
  }
  func clear() {
    if let url { try? FileManager.default.removeItem(at: url) }
  }
}
