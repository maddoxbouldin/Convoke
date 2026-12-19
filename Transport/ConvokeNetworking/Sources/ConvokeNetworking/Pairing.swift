import Foundation
import Security

func identifier(_ value: String) -> Bool {
  (1...160).contains(value.utf8.count)
    && value.utf8.allSatisfy {
      (65...90).contains($0) || (97...122).contains($0) || (48...57).contains($0) || $0 == 95
        || $0 == 45
    }
}

/// Scan the QR payload locally or paste the complete invitation into a secure field.
/// Present origin and mode for confirmation before calling pair.
public struct Invitation: Sendable, CustomStringConvertible, CustomReflectable {
  public let origin: URL
  public let mode: Mode
  public let chatID: String?
  let bearer: String
  let raw: String
  public var description: String { "Invitation(redacted)" }
  public var customMirror: Mirror { Mirror(self, children: [:]) }

  public init(_ payload: String) throws {
    try self.init(payload, allowLoopback: false)
  }

  init(_ payload: String, allowLoopback: Bool) throws {
    guard payload.utf8.count < 512,
      let parts = payload.wholeMatch(
        of:
          /((?:http|https):\/\/[a-z0-9.-]+(?::[0-9]{1,5})?)\/remote\/#key=([A-Za-z0-9_-]{43})(?:&chat=([A-Za-z0-9_-]{1,160}))?/
      ),
      let endpoint = URL(string: String(parts.1)), let host = endpoint.host
    else {
      throw ConnectionError.invalidInvitation
    }
    if endpoint.scheme == "https", endpoint.port == 8443,
      host.wholeMatch(of: /[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.ts\.net/) != nil {
      mode = .internet
    } else if endpoint.scheme == "https", endpoint.port == nil,
      host.wholeMatch(of: /[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.trycloudflare\.com/) != nil
    {
      mode = .internet
    } else {
      let octets = host.split(separator: ".", omittingEmptySubsequences: false).compactMap {
        UInt8($0)
      }
      guard endpoint.scheme == "http", let port = endpoint.port, (49152...65535).contains(port),
        octets.count == 4, octets.map(String.init).joined(separator: ".") == host,
        octets[0] == 10 || (octets[0] == 172 && (16...31).contains(octets[1]))
          || (octets[0] == 192 && octets[1] == 168) || (octets[0] == 169 && octets[1] == 254)
          || (allowLoopback && host == "127.0.0.1")
      else { throw ConnectionError.invalidInvitation }
      mode = .lan
    }
    origin = endpoint
    chatID = parts.3.map(String.init)
    bearer = String(parts.2)
    raw = payload
  }
}

/// Opaque data contains the invitation and the write journal. Never log its contents.
public protocol CredentialStore: Sendable {
  func read() throws -> Data?
  func save(_ data: Data) throws
  func clear() throws
}

public struct KeychainStore: CredentialStore {
  private let service: String
  public init(service: String = "ConvokeNetworking.Desktop.v1") { self.service = service }

  private var query: [String: Any] {
    [
      kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
      kSecAttrAccount as String: "active", kSecUseDataProtectionKeychain as String: true,
      kSecAttrSynchronizable as String: false,
    ]
  }

  public func read() throws -> Data? {
    var query = self.query
    query[kSecReturnData as String] = true
    var item: CFTypeRef?
    let code = SecItemCopyMatching(query as CFDictionary, &item)
    if code == errSecItemNotFound { return nil }
    guard code == errSecSuccess, let bytes = item as? Data else { throw ConnectionError.storage }
    return bytes
  }

  public func save(_ data: Data) throws {
    let values: [String: Any] = [
      kSecValueData as String: data,
      kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
    ]
    var result = SecItemUpdate(query as CFDictionary, values as CFDictionary)
    if result == errSecItemNotFound {
      result = SecItemAdd(query.merging(values) { _, new in new } as CFDictionary, nil)
    }
    guard result == errSecSuccess else { throw ConnectionError.storage }
  }

  public func clear() throws {
    let result = SecItemDelete(query as CFDictionary)
    guard result == errSecSuccess || result == errSecItemNotFound else {
      throw ConnectionError.storage
    }
  }
}
