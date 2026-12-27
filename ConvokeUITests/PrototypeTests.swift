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
    func testInboxShowsWorkerRequestAndOpensItsChat() {
        let app = launch(layout: "inbox")
        let request = app.buttons.matching(NSPredicate(
            format: "label CONTAINS %@ AND label CONTAINS %@", "Map design", "Needs input"
        )).firstMatch
        XCTAssertTrue(request.waitForExistence(timeout: 15))
        request.tap()
        XCTAssertTrue(app.buttons["Dictate message"].waitForExistence(timeout: 15))
        XCTAssertTrue(app.buttons["Inbox"].isHittable)
    }

    func testActivityAndFileReviewFromChat() {
        let app = launch(layout: "running")
        let command = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "Ran command")).firstMatch
        XCTAssertTrue(command.waitForExistence(timeout: 20))
        app.buttons["More options"].tap()
        app.buttons["Command activity"].tap()
        XCTAssertTrue(app.navigationBars["Command activity"].waitForExistence(timeout: 5))
        app.buttons["Done"].tap()
        app.buttons["More options"].tap()
        app.buttons["Files & changes"].tap()
        XCTAssertTrue(app.navigationBars["Files & changes"].waitForExistence(timeout: 5))
        app.segmentedControls.buttons["Files"].tap()
        XCTAssertTrue(app.staticTexts["Route.swift"].waitForExistence(timeout: 5))
    }

    func testWideTableScrollDoesNotOpenDrawer() {
        let app = launch(layout: "table")
        let header = app.staticTexts["What"]
        XCTAssertTrue(header.waitForExistence(timeout: 20))
        XCTAssertTrue(app.staticTexts["Size"].exists)
        XCTAssertFalse(app.staticTexts["|---|---|---|"].exists)
        header.swipeRight()
        XCTAssertFalse(app.buttons["Close conversations"].waitForExistence(timeout: 1))
    }

    func testImageViewerOffersDownloadCopyAndSystemShare() {
        let app = launch(layout: "image")
        let preview = app.buttons["Open image Harbor.png"]
        XCTAssertTrue(preview.waitForExistence(timeout: 20))
        preview.tap()
        XCTAssertTrue(app.buttons["Download to Photos"].waitForExistence(timeout: 5))
        let menu = app.buttons["Image options"]
        XCTAssertTrue(menu.waitForExistence(timeout: 5))
        menu.tap()
        XCTAssertTrue(app.buttons["Copy Image"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Share…"].exists)
        XCTAssertTrue(app.buttons["Save to Files"].exists)
    }

    func testRunningChatShowsCommandBetweenUpdates() {
        let app = launch(layout: "running")
        let command = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "Ran command")).firstMatch
        XCTAssertTrue(command.waitForExistence(timeout: 20))
        XCTAssertTrue(app.staticTexts["I’ll check the harbor route."].exists)
        XCTAssertTrue(app.staticTexts["The route starts at the station."].exists)
        command.tap()
        XCTAssertTrue(app.staticTexts["Read Route.swift"].waitForExistence(timeout: 5))
    }

    func testSingleTapExpandsComposerAndModelOptionsStayInline() {
        let app = launch(layout: "chat")
        let field = app.descendants(matching: .any).matching(identifier: "chat-composer").firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 20))
        field.coordinate(withNormalizedOffset: CGVector(dx: 0.65, dy: 0.25)).tap()
        let tutorial = NSPredicate(format: "label CONTAINS[c] %@", "Speed up your typing")
        if app.staticTexts.matching(tutorial).firstMatch.waitForExistence(timeout: 2) {
            app.buttons["Continue"].firstMatch.tap()
        }
        let model = app.buttons["Model"]
        XCTAssertTrue(model.waitForExistence(timeout: 5))
        model.tap()
        let astra = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "GPT-6.3 Astra")).firstMatch
        XCTAssertTrue(astra.waitForExistence(timeout: 10))
        astra.tap()
        XCTAssertTrue(app.buttons["Medium"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["Reasoning"].exists)
        XCTAssertTrue(astra.exists)
    }

    func testScreensIsReachableWithoutOpeningAChat() {
        let app = launch(layout: "home")
        let screens = app.buttons["Screens"]
        XCTAssertTrue(screens.waitForExistence(timeout: 30))
        screens.tap()
        XCTAssertTrue(app.staticTexts["Screen streaming is off"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.buttons["Try Again"].exists)
        XCTAssertTrue(app.buttons["Chats"].isHittable)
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
        XCTAssertLessThanOrEqual(followUp.frame.maxY, workspace.frame.minY)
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
