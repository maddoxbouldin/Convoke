import Foundation
import Testing
import ConvokeDomain
import ConvokeNetworking
@testable import ConvokeRemote

@Test(arguments: [401, 403])
func readOnlyBridgeClearsExpiredAccess(status: Int) async throws {
    let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
        .appendingPathComponent("../../../Contracts/v1/session.json")
    let fixture = try #require(JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [String: Any])
    func response(_ name: String) throws -> MockTransport.Step {
        .reply(HTTPReply(status: 200, data: try JSONSerialization.data(withJSONObject: fixture[name] as Any)))
    }
    let list = try response("list")
    let transport = try MockTransport([list, list, list, response("detail"), list, response("delta"),
                                       .reply(HTTPReply(status: status))])
    let invite = try DesktopInvite("http://192.168.1.10:55000/remote/#key=" + String(repeating: "a", count: 43))
    await #expect(throws: ConnectionError.untrustedNetwork) {
        _ = try await DesktopBridge.connect(invite, trustedLAN: false, transport: transport, writes: false)
    }
    let bridge = try await DesktopBridge.connect(invite, trustedLAN: true, transport: transport, writes: false)
    let rows = try await bridge.listChats()
    let id = try #require(rows.first?.id)
    let full = try await bridge.chat(id: id)
    let next = try await bridge.chat(id: id)
    #expect(full.messages == next.messages && !next.messages.isEmpty)
    #expect(!next.canSend && !next.canStop)
    await #expect(throws: ConvokeError.unsupported(.sendMessage)) {
        try await bridge.send("test", chatID: id)
    }
    await #expect(throws: status == 401 ? ConnectionError.expired : .forbidden) {
        _ = try await bridge.listChats()
    }
    let caps = await bridge.capabilities
    #expect(!caps.supports(.readChat))
    await #expect(throws: ConnectionError.disconnected) { _ = try await bridge.chat(id: id) }
    #expect(await transport.methods == Array(repeating: "GET", count: 7))
}
