import SwiftUI
import UIKit

struct MessageEditor: UIViewRepresentable {
    @Binding var text: String
    @Binding var focused: Bool
    let placeholder: String
    let pasteImage: ((UIImage?) -> Void)?
    @Environment(\.isEnabled) private var enabled

    final class Editor: UITextView {
        var receive: ((UIImage?) -> Void)?
        var wantsFocus = false
        override func didMoveToWindow() {
            super.didMoveToWindow()
            if window != nil && wantsFocus { becomeFirstResponder() }
        }
        override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
            if action == #selector(paste(_:)), receive != nil, isEditable, UIPasteboard.general.hasImages { return true }
            return super.canPerformAction(action, withSender: sender)
        }
        override func paste(_ sender: Any?) {
            if isEditable, let receive, UIPasteboard.general.hasImages {
                receive(UIPasteboard.general.image)
            } else { super.paste(sender) }
        }
    }

    final class Coordinator: NSObject, UITextViewDelegate {
        var parent: MessageEditor
        init(_ parent: MessageEditor) { self.parent = parent }
        func textViewDidChange(_ view: UITextView) { parent.text = view.text }
        func textViewDidBeginEditing(_ view: UITextView) { if !parent.focused { parent.focused = true } }
        func textViewDidEndEditing(_ view: UITextView) { if parent.focused { parent.focused = false } }
    }

    func makeCoordinator() -> Coordinator { Coordinator(self) }
    func makeUIView(context: Context) -> Editor {
        let editor = Editor()
        editor.delegate = context.coordinator
        editor.font = .preferredFont(forTextStyle: .body)
        editor.adjustsFontForContentSizeCategory = true
        editor.backgroundColor = .clear
        editor.textContainer.lineFragmentPadding = 0
        editor.textContainerInset = UIEdgeInsets(top: 9, left: 0, bottom: 9, right: 0)
        editor.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        return editor
    }
    func updateUIView(_ editor: Editor, context: Context) {
        context.coordinator.parent = self
        editor.accessibilityLabel = placeholder
        editor.receive = pasteImage
        editor.isEditable = enabled
        if editor.text != text && editor.markedTextRange == nil { editor.text = text }
        editor.wantsFocus = focused && enabled
        if editor.window != nil && editor.wantsFocus && !editor.isFirstResponder { editor.becomeFirstResponder() }
        if !focused && editor.isFirstResponder { editor.resignFirstResponder() }
    }
    func sizeThatFits(_ proposal: ProposedViewSize, uiView: Editor, context: Context) -> CGSize? {
        guard let width = proposal.width, width.isFinite else { return nil }
        let height = uiView.sizeThatFits(CGSize(width: width, height: CGFloat.greatestFiniteMagnitude)).height
        return CGSize(width: width, height: min(height, (uiView.font?.lineHeight ?? 22) * 5 + 18))
    }
}

struct ComposerEditor: View {
    @Binding var text: String
    let focused: FocusState<Bool>.Binding
    let placeholder: String
    let acceptsImage: Bool
    let attach: (ChatSession.Attachment) -> Void
    @State private var pasteFailed = false

    private func stageImage(_ image: UIImage?) {
        guard let image, let file = ComposerCamera.attachment(from: image) else {
            pasteFailed = true
            return
        }
        attach(file)
    }

    var body: some View {
        MessageEditor(text: $text,
                      focused: Binding(get: { focused.wrappedValue }, set: { focused.wrappedValue = $0 }),
                      placeholder: placeholder, pasteImage: acceptsImage ? { image in stageImage(image) } : nil)
            .focused(focused)
            .overlay(alignment: .leading) {
                if text.isEmpty {
                    Text(LocalizedStringKey(placeholder)).foregroundStyle(ConvokeStyle.muted)
                        .allowsHitTesting(false).accessibilityHidden(true)
                }
            }
            .alert("Unable to paste image", isPresented: $pasteFailed) {
                Button("OK", role: .cancel) {}
            }
    }
}
