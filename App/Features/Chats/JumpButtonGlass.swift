import SwiftUI

struct JumpButtonGlass: ViewModifier {
    func body(content: Content) -> some View {
        #if compiler(>=6.2)
        if #available(iOS 26.0, *) {
            content.glassEffect(.regular.interactive(), in: Circle())
        } else {
            material(content)
        }
        #else
        material(content)
        #endif
    }

    private func material(_ content: Content) -> some View {
        content
            .background(.ultraThinMaterial, in: Circle())
            .overlay { Circle().strokeBorder(.white.opacity(0.18), lineWidth: 0.75) }
            .shadow(color: .black.opacity(0.16), radius: 4, y: 2)
    }
}
