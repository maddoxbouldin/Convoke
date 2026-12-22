import SwiftUI
import UIKit

struct ComposerDictationStatus: View {
    let dictation: ComposerDictation

    var body: some View {
        if !dictation.isIdle {
            HStack(spacing: 8) {
                if dictation.isListening {
                    Image(systemName: "waveform")
                        .accessibilityHidden(true)
                } else {
                    ProgressView().controlSize(.small).accessibilityHidden(true)
                }
                Text(status)
                    .font(.footnote.weight(.medium))
                Spacer(minLength: 0)
                Button(role: .cancel) {
                    dictation.cancel()
                } label: {
                    Label("Cancel dictation", systemImage: "xmark")
                        .labelStyle(.iconOnly)
                        .font(.caption.weight(.semibold))
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
            .foregroundStyle(ConvokeStyle.text)
            .padding(.leading, 10)
        }
    }

    private var status: LocalizedStringKey {
        switch dictation.phase {
        case .idle: ""
        case .authorizing: "Starting dictation…"
        case .listening: "Listening…"
        case .finishing: "Transcribing…"
        }
    }
}

struct ComposerDictationAlert: ViewModifier {
    let dictation: ComposerDictation
    @Environment(\.openURL) private var openURL

    func body(content: Content) -> some View {
        content.alert("Dictation unavailable", isPresented: Binding(
            get: { dictation.problem != nil },
            set: { if !$0 { dictation.problem = nil } }
        )) {
            if dictation.offersSettings {
                Button("Open Settings") {
                    if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
                }
            }
            Button("OK", role: .cancel) {}
        } message: {
            Text(dictation.problem ?? "")
        }
    }
}
