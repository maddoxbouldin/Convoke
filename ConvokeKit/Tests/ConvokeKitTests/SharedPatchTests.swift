import Foundation
import ConvokeDomain
import Testing

@Test func displayPatchHandlesMultipleFilesAndHeaderLikeContent() {
    let patch = """
    diff --git a/one.swift b/one.swift
    --- a/one.swift
    +++ b/one.swift
    @@ -1 +1 @@
    --- old
    +++ new
    diff --git a/two.txt b/two.txt
    --- a/two.txt
    +++ /dev/null
    @@ -1 +0,0 @@
    -line
    """
    let result = SharedPatch.inMessage(patch.replacingOccurrences(of: "\n", with: "\r\n"))
    #expect(result.map(\.name) == ["one.swift", "two.txt"])
    #expect(result.map(\.added) == [1, 0])
    #expect(result.map(\.removed) == [1, 1])
    #expect(result.first?.lines.map(\.kind) == [.header, .deletion, .addition])
}

@Test func onlyTreatExplicitFragmentsAsPatches() {
    #expect(SharedPatch.inMessage("List of differences\n- first\n+ second").isEmpty)
    #expect(SharedPatch.inMessage("```swift\n- old\n+ new\n```").isEmpty)
    let fragment = SharedPatch.inMessage("Suggestion\n```diff\n-old\n+new\n```")
    #expect(fragment.first?.added == 1)
    #expect(fragment.first?.removed == 1)
}

@Test func activityCountsRequireCompletedChanges() {
    #expect(ReportedFile(name: "x", action: "edited", completed: true).isChange)
    #expect(!ReportedFile(name: "x", action: "edited").isChange)
    #expect(!ReportedFile(name: "x", action: "read", completed: true).isChange)
    #expect(!ReportedFile(name: "x", action: "unknown", completed: true).isChange)
}
