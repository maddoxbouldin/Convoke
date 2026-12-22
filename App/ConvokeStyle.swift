import SwiftUI

enum ConvokeStyle {
    private static func ink(_ light: UInt32, _ dark: UInt32) -> Color {
        Color(uiColor: UIColor { traits in
            let hex = traits.userInterfaceStyle == .dark ? dark : light
            return UIColor(red: CGFloat(hex >> 16) / 255, green: CGFloat((hex >> 8) & 255) / 255,
                           blue: CGFloat(hex & 255) / 255, alpha: 1)
        })
    }

    static let canvas = ink(0xFCFBF9, 0x1A1E28)
    static let panel = ink(0xFFFFFF, 0x212630)
    static let raised = ink(0xF1F0ED, 0x292F3B)
    static let text = ink(0x232321, 0xE8EDF7)
    static let muted = ink(0x686760, 0xAAB2C2)
    static let line = ink(0xE5E3DE, 0x393F4D)
    static let accent = ink(0x2763BE, 0x89BAFF)
    static let online = ink(0x257351, 0x8DC5AB)
    static let attention = ink(0xA05420, 0xECB17F)
}

struct ConvokeMark: View {
    let size: CGFloat
    var body: some View {
        Canvas { context, bounds in
            context.scaleBy(x: bounds.width / 24, y: bounds.height / 24)
            var path = Path()
            path.move(to: CGPoint(x: 18.5, y: 6.2))
            path.addLine(to: CGPoint(x: 13.5, y: 3.3))
            path.addQuadCurve(to: CGPoint(x: 10.5, y: 3.3), control: CGPoint(x: 12, y: 2.45))
            path.addLine(to: CGPoint(x: 5, y: 6.5))
            path.addQuadCurve(to: CGPoint(x: 3.5, y: 9), control: CGPoint(x: 3.5, y: 7.35))
            path.addLine(to: CGPoint(x: 3.5, y: 15))
            path.addQuadCurve(to: CGPoint(x: 5, y: 17.6), control: CGPoint(x: 3.5, y: 16.75))
            path.addLine(to: CGPoint(x: 10.5, y: 20.8))
            path.addQuadCurve(to: CGPoint(x: 13.5, y: 20.8), control: CGPoint(x: 12, y: 21.65))
            path.addLine(to: CGPoint(x: 19, y: 17.6))
            path.addQuadCurve(to: CGPoint(x: 20.5, y: 15), control: CGPoint(x: 20.5, y: 16.75))
            path.addLine(to: CGPoint(x: 20.5, y: 11.9))
            path.move(to: CGPoint(x: 8, y: 9.4))
            path.addLines([CGPoint(x: 8, y: 9.4), CGPoint(x: 12, y: 7), CGPoint(x: 16, y: 9.4),
                           CGPoint(x: 16, y: 14.2), CGPoint(x: 12, y: 16.6), CGPoint(x: 8, y: 14.2),
                           CGPoint(x: 8, y: 9.4)])
            path.move(to: CGPoint(x: 16, y: 9.4))
            path.addLines([CGPoint(x: 16, y: 9.4), CGPoint(x: 20.5, y: 6.8)])
            path.move(to: CGPoint(x: 8, y: 9.4))
            path.addLines([CGPoint(x: 8, y: 9.4), CGPoint(x: 12, y: 12), CGPoint(x: 16, y: 9.4)])
            path.move(to: CGPoint(x: 12, y: 12))
            path.addLines([CGPoint(x: 12, y: 12), CGPoint(x: 12, y: 16.6)])
            context.stroke(path, with: .foreground, style: StrokeStyle(lineWidth: 1.65, lineCap: .round, lineJoin: .round))
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

struct PrimaryAction: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.body.weight(.semibold))
            .frame(maxWidth: .infinity, minHeight: 52)
            .foregroundStyle(ConvokeStyle.canvas)
            .background(ConvokeStyle.text, in: Capsule())
            .opacity(configuration.isPressed ? 0.78 : 1)
    }
}
