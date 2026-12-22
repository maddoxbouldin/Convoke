import Foundation
import Testing
@testable import ConvokeNetworking

@Test func speedOnlyForAdvertisedModel() throws {
  let json = """
    {"providers":[{"id":"test","label":"Test","models":[
      {"id":"a","label":"A","defaultMode":"high","modes":[{"id":"high","label":"High"}],
       "serviceTiers":[{"id":"fast","label":"Fast"}],"defaultServiceTier":"fast"},
      {"id":"b","label":"B","defaultMode":"","modes":[]}
    ]}],"selection":{"provider":"test","model":"a","serviceTier":"fast"}}
    """
  let catalog = try JSONDecoder().decode(DesktopCatalog.self, from: Data(json.utf8))
  #expect(catalog.valid)
  #expect(catalog.selection?.serviceTier == "fast")
  #expect(catalog.permits(DesktopSelection(provider: "test", model: "a", serviceTier: "fast")))
  #expect(catalog.permits(DesktopSelection(provider: "test", model: "a", serviceTier: "")))
  #expect(!catalog.permits(DesktopSelection(provider: "test", model: "a", serviceTier: "other")))
  #expect(!catalog.permits(DesktopSelection(provider: "test", model: "b", serviceTier: "fast")))
  #expect(!catalog.permits(DesktopSelection(provider: "test", model: "b", serviceTier: "")))
  let legacy = DesktopSelection(provider: "test", model: "b")
  #expect(catalog.permits(legacy))
  let data = try JSONEncoder().encode(legacy)
  #expect(!String(decoding: data, as: UTF8.self).contains("serviceTier"))
}
