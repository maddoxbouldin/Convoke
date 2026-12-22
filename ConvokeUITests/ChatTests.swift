import XCTest

@MainActor
final class ChatTests: XCTestCase {
    func testPaste() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["-ChatFixture", "-PasteFixture"]
        app.launch()
        let chat = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "Preview check")).firstMatch
        XCTAssertTrue(chat.waitForExistence(timeout: 10))
        chat.tap()
        let attach = app.buttons["Add attachment"]
        XCTAssertTrue(attach.waitForExistence(timeout: 8), "attachment button")
        attach.tap()
        XCTAssertTrue(app.buttons["Camera"].waitForExistence(timeout: 4), "camera action")
        XCTAssertTrue(app.buttons["Photos"].exists)
        XCTAssertTrue(app.buttons["Files"].exists)
        let sheet = XCTAttachment(screenshot: app.screenshot())
        sheet.name = "Attachment picker"
        sheet.lifetime = .keepAlways
        add(sheet)
        app.buttons["Paste image or file"].tap()
        let remove = app.buttons["Remove attachment"]
        XCTAssertTrue(remove.waitForExistence(timeout: 6), "image staged")
        XCTAssertFalse(app.alerts.firstMatch.exists)
        remove.tap()
        let editor = app.textViews.firstMatch
        editor.tap()
        editor.press(forDuration: 1)
        let paste = app.menuItems["Paste"]
        if paste.waitForExistence(timeout: 2) { paste.tap() }
        else { app.buttons["Paste"].tap() }
        XCTAssertTrue(remove.waitForExistence(timeout: 6), "native paste staged")
        XCTAssertFalse(app.alerts.firstMatch.exists)
        editor.tap()
        editor.typeText("Check this")
        let draft = XCTAttachment(screenshot: app.screenshot())
        draft.name = "Caption draft"
        draft.lifetime = .keepAlways
        add(draft)
        let send = app.buttons["Send attachment"]
        send.tap()
        app.buttons["Cancel"].tap()
        XCTAssertTrue(remove.exists)
        send.tap()
        app.buttons["Send File"].tap()
        XCTAssertTrue(app.staticTexts["Desktop accepted your message."].waitForExistence(timeout: 8))
        XCTAssertFalse(remove.exists)
    }

    func testReply() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["-ChatFixture", "-ReplyFixture"]
        app.launch()
        let chat = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "Preview check")).firstMatch
        XCTAssertTrue(chat.waitForExistence(timeout: 8))
        chat.tap()
        let view = app.buttons["View changes"]
        XCTAssertTrue(view.waitForExistence(timeout: 8))
        XCTAssertTrue(app.staticTexts["What's new"].exists)
        XCTAssertTrue(app.staticTexts["1 file changed"].exists)
        XCTAssertTrue(app.buttons["Copy reply"].exists)
        XCTAssertTrue(app.buttons["Read aloud"].exists)
        XCTAssertTrue(app.buttons["Share reply"].exists)
        let reply = XCTAttachment(screenshot: app.screenshot())
        reply.name = "Reply"
        reply.lifetime = .keepAlways
        add(reply)
        view.tap()
        XCTAssertTrue(app.staticTexts["+let count = 2"].waitForExistence(timeout: 6))
        XCTAssertTrue(app.staticTexts["-let count = 1"].exists)
        XCTAssertTrue(app.staticTexts["4"].exists)
        let patch = XCTAttachment(screenshot: app.screenshot())
        patch.name = "Patch"
        patch.lifetime = .keepAlways
        add(patch)
    }

    func testTranscript() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["-ChatFixture"]
        app.launch()
        let chat = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "Preview check")).firstMatch
        XCTAssertTrue(chat.waitForExistence(timeout: 8), "chat")
        chat.tap()
        let last = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "Last message")).firstMatch
        XCTAssertTrue(last.waitForExistence(timeout: 10), "latest")
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 6), "keyboard")
        let visible = expectation(for: NSPredicate(format: "hittable == true"), evaluatedWith: last)
        wait(for: [visible], timeout: 6)
        XCTAssertLessThanOrEqual(last.frame.maxY, app.textViews.firstMatch.frame.minY, "latest reply above composer")
        XCTAssertFalse(app.buttons["Save to Files"].exists)
        for name in ["received", "sent"] {
            let image = app.buttons["Open image, " + name + ".png"]
            if !image.isHittable {
                let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.24))
                let end = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.49))
                start.press(forDuration: 0.1, thenDragTo: end, withVelocity: .slow, thenHoldForDuration: 0.4)
            }
            XCTAssertTrue(image.waitForExistence(timeout: 5), name)
            image.tap()
            let menu = app.buttons["Save"]
            XCTAssertTrue(menu.waitForExistence(timeout: 5), "viewer")
            menu.tap()
            XCTAssertTrue(app.buttons["Save to Photos"].waitForExistence(timeout: 4))
            XCTAssertTrue(app.buttons["Save to Files"].exists)
            app.navigationBars.firstMatch.tap()
            app.buttons["Done"].firstMatch.tap()
        }
    }
}
