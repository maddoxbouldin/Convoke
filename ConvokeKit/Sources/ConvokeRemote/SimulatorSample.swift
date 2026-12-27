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
        let handle = "0-0-" + String(repeating: "x", count: 22) + "-" + String(repeating: "y", count: 43)
        let route = "/remote/api/chats/chat0/artifacts/" + handle
        if path == route {
            let png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
            return HTTPReply(status: 200, data: Data(base64Encoded: png) ?? Data(), mime: "image/png")
        }
        let titles = ["Map design", "Playtest notes", "Fix jump timing", "Lighting studies", "Level editor",
                      "Profile cards", "Weekly changelog", "Accessibility review", "Audio cues", "Scoreboard"]
        let now = "2026-01-01T12:00:00Z"
        let inbox = ProcessInfo.processInfo.environment["CONVOKE_LAYOUT"] == "inbox"
        let rows = titles.enumerated().map { index, title in
            var row = ["id": "chat\(index)", "title": title, "status": index == 2 ? "running" : "idle", "updatedAt": now]
            if inbox {
                row["sidebarStatus"] = [0: "waiting_for_input", 1: "running", 3: "running", 4: "failed"][index]
                row["updatedAt"] = Date.now.addingTimeInterval(-Double(index + 1) * 150).ISO8601Format()
            }
            return row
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
            if ProcessInfo.processInfo.environment["CONVOKE_LAYOUT"] == "table" {
                let report = """
                ## Storage summary

                | What | Size | How |
                |---|---|---|
                | Temp files | 7.3 GB | Settings → System → Storage |
                | Previous installer | 2 GB | Remove the old installer after updating |
                | Windows Update downloads | 6.1 GB | Disk Cleanup |
                """
                chat["messages"] = [["id": "sample", "role": "assistant", "text": report, "createdAt": now]]
            } else if ProcessInfo.processInfo.environment["CONVOKE_LAYOUT"] == "image" {
                let file = ["id": handle, "name": "Harbor.png", "kind": "image", "url": route]
                let response: [String: Any] = ["id": "sample", "role": "assistant", "text": "Harbor preview",
                                               "createdAt": now, "artifacts": [file]]
                chat["messages"] = [response]
            } else if ProcessInfo.processInfo.environment["CONVOKE_LAYOUT"] == "running" {
                chat["messages"] = Array(messages.prefix(1))
                chat["status"] = "running"
                chat["canStop"] = true
                chat["stopRunId"] = "designRun"
                let events: [[String: Any]] = [
                    ["type": "text_delta", "sectionId": "1", "text": "I’ll check the harbor route."],
                    ["type": "command_activity", "commandId": "2", "status": "started"],
                    ["type": "command_activity", "commandId": "2", "status": "completed",
                     "exitCode": 0, "files": [["action": "read", "path": "Route.swift"]]],
                    ["type": "text_delta", "sectionId": "3", "text": "The route starts at the station."]
                ]
                chat["pendingText"] = "I’ll check the harbor route.The route starts at the station."
                chat["turn"] = ["id": "designRun", "status": "running", "agentId": "lead", "events": events] as [String: Any]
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
