import SwiftUI
import AVFoundation

@MainActor
final class ReplySpeech: NSObject, ObservableObject, AVSpeechSynthesizerDelegate {
    private let voice = AVSpeechSynthesizer()
    @Published private(set) var active: String?

    override init() {
        super.init()
        voice.delegate = self
    }

    func stop() {
        active = nil
        voice.stopSpeaking(at: .immediate)
    }

    func toggle(id: String, text: String) {
        let current = active
        stop()
        guard id != current else { return }
        active = id
        voice.speak(AVSpeechUtterance(string: text))
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        Task { @MainActor in if !voice.isSpeaking { active = nil } }
    }
}

struct ReplyActions: View {
    let id: String
    let text: String
    let timestamp: String?
    @ObservedObject var speech: ReplySpeech
    @State private var copied = false

    private var date: Date? {
        guard let timestamp else { return nil }
        return (try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(timestamp)) ??
            (try? Date.ISO8601FormatStyle().parse(timestamp))
    }

    var body: some View {
        HStack(spacing: 1) {
            if let date { Text(date, style: .time).font(.caption).padding(.trailing, 6) }
            Button {
                UIPasteboard.general.string = text
                copied = true
            } label: {
                Image(systemName: copied ? "checkmark" : "doc.on.doc").frame(width: 44, height: 44)
            }
            .accessibilityLabel(copied ? "Copied" : "Copy reply")
            .task(id: copied) {
                guard copied else { return }
                try? await Task.sleep(for: .seconds(2))
                copied = false
            }
            Button { speech.toggle(id: id, text: text) } label: {
                Image(systemName: speech.active == id ? "stop.fill" : "speaker.wave.2").frame(width: 44, height: 44)
            }.accessibilityLabel(speech.active == id ? "Stop reading" : "Read aloud")
            ShareLink(item: text) {
                Image(systemName: "square.and.arrow.up").frame(width: 44, height: 44)
            }.accessibilityLabel("Share reply")
        }.buttonStyle(.plain).foregroundStyle(.secondary).font(.subheadline)
    }
}
