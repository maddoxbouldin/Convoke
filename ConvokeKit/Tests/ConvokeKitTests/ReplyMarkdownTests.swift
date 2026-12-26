import ConvokeDomain
import Testing

@Test func storageTableStaysSeparateFromFollowingParagraph() {
    let source = """
    **Safest things to clear**

    | What | Size | How |
    |---|---|---|
    | Temp files | 7.3 GB | Settings → System → Storage |
    | Installer | 2 GB | `AppData\\Local` |

    **Bigger wins**
    """
    #expect(ReplyMarkdown.parse(source) == [
        .prose("**Safest things to clear**"),
        .table([["What", "Size", "How"], ["Temp files", "7.3 GB", "Settings → System → Storage"],
                ["Installer", "2 GB", "`AppData\\Local`"]]),
        .prose("**Bigger wins**")
    ])
}

@Test func tablesRespectCodeAndEscapedPipes() {
    let source = "Name | Command\r\n:---|---:\r\nA \\| B | `a | b`\r\n---\r\n> Run it\r\n> carefully"
    #expect(ReplyMarkdown.parse(source) == [
        .table([["Name", "Command"], ["A | B", "`a | b`"]]), .rule, .quote("Run it\ncarefully")
    ])
    #expect(ReplyMarkdown.parse("```txt\nName | Size\n---|---\n```") == [.code("txt", "Name | Size\n---|---")])
    #expect(ReplyMarkdown.parse("Name | Size\n---|--") == [.prose("Name | Size\n---|--")])
}

@Test func completedAndStreamingMarkdownKeepBlockBoundaries() {
    let source = "## Title\n3. Three\n4) Four\n+ First\n- Second\n\n~~~swift\nlet value = 1"
    #expect(ReplyMarkdown.parse(source) == [
        .heading(2, "Title"), .list(["Three", "Four"], start: 3), .list(["First", "Second"], start: nil),
        .code("swift", "let value = 1")
    ])
}
