import XCTest

@MainActor
final class PrototypeTests: XCTestCase {
    private func launch() -> XCUIApplication {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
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
                XCTAssertTrue(app.buttons["Open Remote"].waitForExistence(timeout: 4))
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
