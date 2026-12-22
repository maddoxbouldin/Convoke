import XCTest

@MainActor
final class PrototypeTests: XCTestCase {
    private func launch(layout: String? = nil) -> XCUIApplication {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        if let layout { app.launchEnvironment["CONVOKE_LAYOUT"] = layout }
        app.launch()
        return app
    }

    private func enter(_ app: XCUIApplication, _ value: String) {
        let paste = app.buttons["Paste a link"]
        XCTAssertTrue(paste.waitForExistence(timeout: 10))
        if !paste.isHittable { app.swipeUp() }
        paste.tap()
        let field = app.secureTextFields.firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        field.tap()
        field.typeText(value)
        let review = app.buttons["Review Invitation"]
        if !review.isHittable { app.swipeUp() }
        review.tap()
    }

    #if targetEnvironment(simulator)
    func testFirstMessagePaste() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["-PasteFixture"]
        app.launchEnvironment["CONVOKE_LAYOUT"] = "home"
        app.launch()
        let editor = app.textViews.firstMatch
        XCTAssertTrue(editor.waitForExistence(timeout: 15))
        editor.tap()
        editor.typeText("Keep this caption")
        app.buttons["Add attachment"].tap()
        app.buttons["Paste image or file"].tap()
        let remove = app.buttons["Remove attachment"]
        XCTAssertTrue(remove.waitForExistence(timeout: 6))
        XCTAssertEqual(editor.value as? String, "Keep this caption")
        remove.tap()
        XCTAssertEqual(editor.value as? String, "Keep this caption")
    }

    func testAttachmentSources() {
        let app = launch(layout: "home")
        let add = app.buttons["Add attachment"]
        XCTAssertTrue(add.waitForExistence(timeout: 30))
        add.tap()
        XCTAssertTrue(app.buttons["Photos"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.buttons["Files"].exists)
    }

    func testComposersStayAboveTabs() {
        let app = launch(layout: "home")
        let workspace = app.buttons["Workspace"]
        XCTAssertTrue(workspace.waitForExistence(timeout: 30))
        let mic = app.buttons["Dictate first message"]
        XCTAssertTrue(mic.waitForExistence(timeout: 10))
        XCTAssertTrue(mic.isHittable)
        XCTAssertLessThanOrEqual(mic.frame.maxY, workspace.frame.minY)
        app.buttons["Show conversations"].tap()
        let chat = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Map design")).firstMatch
        XCTAssertTrue(chat.waitForExistence(timeout: 10))
        chat.tap()
        let followUp = app.buttons["Dictate message"]
        XCTAssertTrue(followUp.waitForExistence(timeout: 10))
        XCTAssertTrue(followUp.isHittable)
        let keyboard = app.keyboards.firstMatch
        XCTAssertTrue(keyboard.waitForExistence(timeout: 5))
        XCTAssertLessThanOrEqual(followUp.frame.maxY, keyboard.frame.minY)
        XCTAssertFalse(workspace.exists && workspace.isHittable)
    }

    func testWorkspaceOpensTranscriptAndSearchesMessages() {
        let app = launch(layout: "home")
        XCTAssertTrue(app.buttons["Workspace"].waitForExistence(timeout: 30))
        app.buttons["Workspace"].tap()
        let chat = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Map design")).firstMatch
        XCTAssertTrue(chat.waitForExistence(timeout: 10))
        chat.tap()
        XCTAssertTrue(app.buttons["Dictate message"].waitForExistence(timeout: 15))
        app.buttons["More options"].tap()
        let find = app.buttons["Find in chat"]
        XCTAssertTrue(find.waitForExistence(timeout: 5))
        find.tap()
        let search = app.searchFields.firstMatch
        XCTAssertTrue(search.waitForExistence(timeout: 5))
        search.tap()
        // New simulator runtimes may show Apple's keyboard introduction on first use.
        let tutorial = NSPredicate(format: "label CONTAINS[c] %@", "Speed up your typing")
        if app.staticTexts.matching(tutorial).firstMatch.waitForExistence(timeout: 2) {
            app.buttons["Continue"].firstMatch.tap()
            search.tap()
        }
        search.typeText("ferry")
        let result = app.buttons.matching(NSPredicate(format: "label CONTAINS[c] %@", "What about the ferry")).firstMatch
        XCTAssertTrue(result.waitForExistence(timeout: 5))
        result.tap()
        XCTAssertTrue(app.buttons["Show conversations"].waitForExistence(timeout: 5))
    }

    func testDrawerCanOpenAndDismiss() {
        let app = launch(layout: "chat")
        XCTAssertTrue(app.buttons["Show conversations"].waitForExistence(timeout: 30))
        app.swipeRight()
        let close = app.buttons["Close conversations"]
        XCTAssertTrue(close.waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Search chats"].exists)
        close.tap()
        XCTAssertTrue(app.buttons["Show conversations"].waitForExistence(timeout: 5))
    }
    #endif

    func testLaunchRequiresPairing() {
        let app = launch()
        XCTAssertTrue(app.buttons["Scan QR Code"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.buttons["Paste a link"].exists)
        XCTAssertFalse(app.tabBars.firstMatch.exists)
        XCTAssertFalse(app.secureTextFields.firstMatch.exists)
        app.buttons["Set up a lasting connection"].tap()
        XCTAssertTrue(app.staticTexts["Pair once with Tailscale"].waitForExistence(timeout: 5))
        app.buttons["Done"].tap()
        XCTAssertTrue(app.buttons["Scan QR Code"].waitForExistence(timeout: 5))
    }

    func testReviewResetsConsentWithoutConnecting() {
        let app = launch()
        let controls = app.switches["Enable desktop controls"]
        for attempt in 0..<2 {
            enter(app, "https://test-pairing.trycloudflare.com/remote/#key=" + String(repeating: "X", count: 43))
            XCTAssertTrue(controls.waitForExistence(timeout: 5))
            XCTAssertEqual(controls.value as? String, "0")
            XCTAssertFalse(app.switches["Remember this desktop"].exists)
            if attempt == 0 {
                let toggle = controls.switches.firstMatch
                let control = toggle.exists ? toggle : controls
                control.tap()
                XCTAssertTrue(app.buttons["Open chats"].waitForExistence(timeout: 4))
            }
            app.buttons["Cancel"].tap()
        }
    }

    func testPrivatePairingAndLANDefaults() {
        let app = launch()
        let key = String(repeating: "X", count: 43)
        enter(app, "https://studio.example.ts.net:8443/remote/#key=" + key)
        let remember = app.switches["Remember this desktop"]
        XCTAssertTrue(remember.waitForExistence(timeout: 5))
        XCTAssertEqual(remember.value as? String, "1")
        XCTAssertEqual(app.switches["Enable desktop controls"].value as? String, "0")
        app.buttons["Cancel"].tap()
        enter(app, "http://192.168.1.2:54000/remote/#key=" + key)
        XCTAssertTrue(app.buttons["Trust Network and Connect"].waitForExistence(timeout: 5))
        XCTAssertFalse(remember.exists)
        XCTAssertFalse(app.switches["Enable desktop controls"].exists)
    }

    func testInvalidInvitation() {
        let app = launch()
        enter(app, "invalid")
        XCTAssertTrue(app.staticTexts["Paste the complete sharing link from Convoke Desktop."].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["Review Invitation"].isEnabled)
    }
}
