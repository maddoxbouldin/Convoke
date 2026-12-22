import Foundation
import Testing
import ConvokeRemote

private func policy(_ host: String) throws -> RemotePagePolicy {
    let input = host + "/remote/#key=" + String(repeating: "X", count: 43)
    return RemotePagePolicy(try DesktopInvite(input))
}

@Test func desktopPageHasOneHTTPSOriginAndPath() throws {
    let host = "https://studio.example.ts.net:8443"
    let trust = try policy(host)
    let home = try #require(URL(string: host + "/remote/"))
    #expect(trust.permitsPage(home))
    for invalid in [
        host + "/remote/?next=elsewhere", host + "/remote/api/chats", host + "/remote/other",
        "https://studio.example.ts.net/remote/", "https://studio.example.ts.net:8444/remote/",
        "http://studio.example.ts.net:8443/remote/", "https://guest@studio.example.ts.net:8443/remote/",
        "https://different.example.ts.net:8443/remote", "https://different.example.ts.net:8443/remote/",
        "https://studio.example.ts.net.evil.invalid:8443/remote/"
    ] {
        let url = try #require(URL(string: invalid))
        #expect(!trust.permitsPage(url))
        #expect(!trust.permitsDownload(url))
        #expect(!trust.permitsExternalLink(url))
    }
    let lan = "http://192.168.1.2:54000"
    let local = try policy(lan)
    let localPage = try #require(URL(string: lan + "/remote/"))
    #expect(!local.permitsPage(localPage))
}

@Test func onlyThePairedComputersArtifactsCanDownload() throws {
    let origin = "https://private-test.trycloudflare.com"
    let trust = try policy(origin)
    let path = "/remote/api/chats/chat_1/artifacts/file-1"
    let file = try #require(URL(string: origin + path))
    #expect(trust.permitsDownload(file))
    #expect(!trust.permitsExternalLink(file))
    for invalid in [origin + path + "?next=other", origin + path + "#key=bad",
                    origin + path + "/other", origin + path + "%2Fextra",
                    origin + "/remote/api/chats/uploads/test", "https://other.example" + path] {
        let url = try #require(URL(string: invalid))
        #expect(!trust.permitsDownload(url))
        #expect(!trust.permitsExternalLink(url))
    }
    let external = try #require(URL(string: "https://example.org/document"))
    #expect(trust.permitsExternalLink(external))
    #expect(!trust.permitsPage(external))
}
