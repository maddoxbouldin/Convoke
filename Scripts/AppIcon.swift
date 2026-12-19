// Package the desktop icon in the opaque RGB format required by the iOS asset catalog.
import AppKit
let image = NSImage(contentsOfFile: "Scripts/Convoke.ico")!
let rgb = CGColorSpace(name: CGColorSpace.sRGB)!
let context = CGContext(data: nil, width: 1024, height: 1024, bitsPerComponent: 8,
    bytesPerRow: 0, space: rgb, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
let rect = CGRect(x: 0, y: 0, width: 1024, height: 1024)
context.setFillColor(CGColor(gray: 0.08, alpha: 1))
context.fill(rect)
context.interpolationQuality = .high
context.draw(image.cgImage(forProposedRect: nil, context: nil, hints: nil)!, in: rect)
let png = NSBitmapImageRep(cgImage: context.makeImage()!).representation(using: .png, properties: [:])!
try png.write(to: URL(fileURLWithPath: "App/Assets.xcassets/AppIcon.appiconset/Icon.png"))
