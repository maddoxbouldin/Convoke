#if DEBUG && targetEnvironment(simulator)
import Foundation
import ConvokeNetworking

// Only the simulator's explicit layout check can create this offline desktop.
// No credential store, network requests, real device names or real chat data.
extension DesktopBridge {
    public static func layoutSample() async throws -> (DesktopInvite, DesktopBridge) {
        let link = "https://sample-only.trycloudflare.com/remote/#key=" + String(repeating: "s", count: 43)
        let invite = try DesktopInvite(link)
        let bridge = try await connect(invite, trustedLAN: false, transport: LayoutTransport(), writes: true)
        return (invite, bridge)
    }
}

private struct LayoutTransport: HTTPTransport {
    func send(_ request: URLRequest, limit: Int) async throws -> HTTPReply {
        guard request.httpMethod == "GET", let path = request.url?.path else { return HTTPReply(status: 403) }
        if path == "/remote/api/chats/screens" { return HTTPReply(status: 403) }
        let titles = ["Map design", "Playtest notes", "Fix jump timing", "Lighting studies", "Level editor",
                      "Profile cards", "Weekly changelog", "Accessibility review", "Audio cues", "Scoreboard"]
        let now = "2026-01-01T12:00:00Z"
        let rows = titles.enumerated().map { index, title in
            ["id": "chat\(index)", "title": title, "status": index == 2 ? "running" : "idle", "updatedAt": now]
        }
        let result: [String: Any]
        if path.hasSuffix("/model") || path.hasSuffix("/models") {
            let model: [String: Any] = ["id": "astra", "label": "GPT-6.3 Astra", "defaultMode": "high",
                "modes": [["id": "high", "label": "High"], ["id": "medium", "label": "Medium"]],
                "serviceTiers": [["id": "fast", "label": "Fast"]]]
            result = ["providers": [["id": "codex", "label": "Codex", "models": [model]]],
                      "selection": ["provider": "codex", "model": "astra", "reasoningMode": "high"]]
        } else if path.hasSuffix("/chats") {
            result = ["chats": rows, "mode": "internet", "scope": "workspace",
                      "projects": [["id": "game", "name": "Adventure"]]]
        } else {
            let messages = [
                ["id": "m1", "role": "user", "text": "Can we make the harbor easier to navigate?", "createdAt": now],
                ["id": "m2", "role": "assistant", "text": "I’d use **the lighthouse** as the main landmark. You can see it from both bridges.\n\n## Try this route\nWalk from the station to the water, then turn left at the crane.\n\n\u{60}\u{60}\u{60}swift\nlet waypoints = [station, pier, beacon]\n\u{60}\u{60}\u{60}", "createdAt": now],
                ["id": "m3", "role": "user", "text": "What about the ferry?", "createdAt": now],
                ["id": "m4", "role": "assistant", "text": "Move the ferry stop beside the pier so players can spot it from the station.", "createdAt": now]
            ]
            var chat: [String: Any] = rows[0]
            if ProcessInfo.processInfo.environment["CONVOKE_LAYOUT"] == "running" {
                chat["messages"] = Array(messages.prefix(1))
                chat["status"] = "running"
                chat["canStop"] = true
                chat["stopRunId"] = "designRun"
            } else {
                chat["messages"] = messages
            }
            chat["historyVersion"] = "ZeHuYDrhygNumrzMFIQ2gL5rdoPyJVjC9_wH6AEAMZk"
            chat["model"] = ["provider": "Codex", "model": "GPT-6.3 Astra", "reasoning": "High"]
            chat["canChangeModel"] = true
            chat["agents"] = [["id": "design", "label": "Design", "status": "completed"]]
            result = ["chat": chat]
        }
        return HTTPReply(status: 200, data: try JSONSerialization.data(withJSONObject: result))
    }
}
#endif
