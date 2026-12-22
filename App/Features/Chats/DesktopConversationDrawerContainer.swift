import SwiftUI

struct DesktopConversationDrawerContainer<Content: View, Drawer: View>: View {
    @Binding var isOpen: Bool

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.layoutDirection) private var layoutDirection
    @GestureState private var drag: DrawerDrag = .undecided

    private let content: Content
    private let drawer: Drawer

    private enum DrawerDrag {
        case undecided
        case vertical
        case horizontal(CGFloat)

        var translation: CGFloat {
            if case .horizontal(let translation) = self { return translation }
            return 0
        }
    }

    init(isOpen: Binding<Bool>, @ViewBuilder content: () -> Content, @ViewBuilder drawer: () -> Drawer) {
        _isOpen = isOpen
        self.content = content()
        self.drawer = drawer()
    }

    var body: some View {
        content
            .accessibilityHidden(isOpen)
            .overlay {
                GeometryReader { geometry in
                    let width = min(420, max(0, geometry.size.width - 42))
                    let closedOffset = width + geometry.safeAreaInsets.leading
                    let revealed = min(closedOffset, max(0, (isOpen ? closedOffset : 0) + drag.translation))
                    let visibility = closedOffset > 0 ? revealed / closedOffset : 0

                    ZStack(alignment: .leading) {
                        if isOpen || visibility > 0 {
                            Button {
                                isOpen = false
                            } label: {
                                Color.black.opacity(0.38 * visibility)
                                    .ignoresSafeArea()
                            }
                            .buttonStyle(.plain)
                            .allowsHitTesting(isOpen)
                            .accessibilityHidden(!isOpen)
                            .accessibilityLabel("Close conversations")
                            .transition(.identity)
                        }

                        drawer
                            .frame(width: width)
                            .frame(maxHeight: .infinity)
                            .background {
                                ConvokeStyle.panel
                                    .ignoresSafeArea(.container, edges: [.leading, .vertical])
                            }
                            .overlay(alignment: .trailing) {
                                Rectangle()
                                    .fill(ConvokeStyle.line)
                                    .frame(width: 1)
                                    .ignoresSafeArea(.container, edges: .vertical)
                                    .allowsHitTesting(false)
                            }
                            .offset(x: (revealed - closedOffset) * horizontalDirection)
                            .allowsHitTesting(isOpen)
                            .accessibilityHidden(!isOpen)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
                }
            }
            .animation(reduceMotion ? nil : .spring(response: 0.32, dampingFraction: 0.87), value: isOpen)
            .simultaneousGesture(swipe)
            .accessibilityAction(.escape) { isOpen = false }
    }

    private var horizontalDirection: CGFloat { layoutDirection == .leftToRight ? 1 : -1 }

    private var swipe: some Gesture {
        // Attach to the whole shell so a horizontal swipe can start within the transcript.
        DragGesture(minimumDistance: 16, coordinateSpace: .global)
            .updating($drag) { value, state, transaction in
                let translation = value.translation.width * horizontalDirection
                transaction.animation = nil
                switch state {
                case .undecided:
                    state = abs(translation) >= abs(value.translation.height) * 1.35
                        ? .horizontal(translation) : .vertical
                case .horizontal:
                    state = .horizontal(translation)
                case .vertical:
                    break
                }
            }
            .onEnded { value in
                if case .vertical = drag { return }
                guard abs(value.translation.width) >= abs(value.translation.height) * 1.35 else { return }
                let direction = horizontalDirection * (isOpen ? -1 : 1)
                let distance = value.translation.width * direction
                let projected = value.predictedEndTranslation.width * direction
                if distance >= 54 || (distance >= 24 && projected >= 100) {
                    isOpen.toggle()
                }
            }
    }
}
