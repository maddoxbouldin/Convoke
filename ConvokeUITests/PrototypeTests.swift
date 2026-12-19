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

    func testLaunchRequiresPairing() {
        let app = launch()
        XCTAssertTrue(app.buttons["Scan QR Code"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.secureTextFields.firstMatch.exists)
        XCTAssertFalse(app.buttons["Review Invitation"].isEnabled)
        XCTAssertFalse(app.tabBars.firstMatch.exists)
        XCTAssertFalse(app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Welcome'")).firstMatch.exists)
    }

    func testReviewResetsConsentWithoutConnecting() {
        let app = launch()
        let field = app.secureTextFields.firstMatch
        let controls = app.switches["Enable desktop controls"]
        for attempt in 0..<2 {
            XCTAssertTrue(field.waitForExistence(timeout: 5))
            field.tap()
            field.typeText("https://test-pairing.trycloudflare.com/remote/#key=" + String(repeating: "X", count: 43))
            app.buttons["Review Invitation"].tap()
            XCTAssertTrue(controls.waitForExistence(timeout: 5))
            XCTAssertEqual(controls.value as? String, "0")
            if attempt == 0 {
                // A SwiftUI Form exposes the labelled row and the native switch within it.
                let toggle = controls.switches.firstMatch
                let control = toggle.exists ? toggle : controls
                XCTAssertTrue(control.isHittable)
                control.tap()
                let enabled = expectation(for: NSPredicate(format: "value == '1'"), evaluatedWith: controls)
                wait(for: [enabled], timeout: 4)
            }
            app.buttons["Cancel"].tap()
        }
        XCTAssertTrue(app.buttons["Scan QR Code"].waitForExistence(timeout: 5))
    }

    func testInvalidInvitation() {
        let app = launch()
        XCTAssertTrue(app.buttons["Scan QR Code"].waitForExistence(timeout: 5))
        let input = app.secureTextFields.firstMatch
        input.tap()
        input.typeText("invalid")
        let review = app.buttons["Review Invitation"]
        review.tap()
        XCTAssertTrue(app.staticTexts["Paste the complete sharing link from Convoke Desktop."].waitForExistence(timeout: 5))
        XCTAssertFalse(review.isEnabled)
    }
}
