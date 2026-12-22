import Foundation

public struct DesktopProjectChoice: Codable, Identifiable, Sendable {
  public let id, name: String
}

public struct DesktopDisplay: Codable, Sendable {
  public let provider, model, reasoning: String
}

public struct DesktopSelection: Codable, Equatable, Sendable {
  public let provider, model: String
  public let reasoningMode: String?
  public let serviceTier: String?

  public init(provider: String, model: String, reasoningMode: String? = nil, serviceTier: String? = nil) {
    self.provider = provider
    self.model = model
    self.reasoningMode = reasoningMode
    self.serviceTier = serviceTier
  }
}

public struct DesktopCatalog: Codable, Sendable {
  public struct Provider: Codable, Identifiable, Sendable {
    public let id, label: String
    public let models: [Model]
  }

  public struct Model: Codable, Identifiable, Sendable {
    public let id, label, defaultMode: String
    public let modes: [Reasoning]
    public let serviceTiers: [Reasoning]?
    public let defaultServiceTier: String?
  }

  public struct Reasoning: Codable, Identifiable, Sendable {
    public let id, label: String
  }

  public let providers: [Provider]
  public let selection: DesktopSelection?

  func permits(_ choice: DesktopSelection) -> Bool {
    guard let provider = providers.first(where: { $0.id == choice.provider }),
      let model = provider.models.first(where: { $0.id == choice.model })
    else { return false }
    if let tier = choice.serviceTier {
      guard let tiers = model.serviceTiers, !tiers.isEmpty,
        tier.isEmpty || tiers.contains(where: { $0.id == tier }) else { return false }
    }
    guard let mode = choice.reasoningMode, !mode.isEmpty else { return true }
    return model.modes.contains { $0.id == mode }
  }

  var valid: Bool {
    func unique<T: Identifiable>(_ items: [T], limit: Int) -> Bool where T.ID == String {
      items.count <= limit && items.allSatisfy { !$0.id.isEmpty }
        && Set(items.map(\.id)).count == items.count
    }
    return unique(providers, limit: 32)
      && providers.reduce(0) { $0 + $1.models.count } <= 384
      && providers.allSatisfy { provider in
        unique(provider.models, limit: 64) && provider.models.allSatisfy { model in
          model.id.utf16.count <= 300 && unique(model.modes, limit: 10)
            && unique(model.serviceTiers ?? [], limit: 10)
        }
      }
  }
}
