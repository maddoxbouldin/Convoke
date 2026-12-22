import ConvokeDomain
import SwiftUI

struct ChatComposer: View {
    let session: ChatSession
    let current: ChatSession.Transcript
    let chatID: String
    @Binding var focused: Bool
    @State private var incoming: UIImage?
    @State private var preparing = false
    @State private var pasteFailed = false
    @State private var replacement: ChatSession.Attachment?
    @Environment(\.accessibilityReduceTransparency) private var solid
    let review: (ChatSession.Action) -> Void

    private enum DeliveryMode { case queue, steer(String?) }

    @State private var delivery: DeliveryMode = .queue
    @Environment(\.dynamicTypeSize) private var typeSize

    private var question: ChatQuestion? { current.detail.question }

    private var draft: Binding<String> {
        Binding(
            get: { session.draft(in: chatID, answering: question) },
            set: { session.edit($0, in: chatID, answering: question) }
        )
    }

    private var attachment: ChatSession.Attachment? {
        question == nil ? session.attachment(in: chatID) : nil
    }

    private var canChooseSteering: Bool { current.canSteer && attachment == nil }

    private var isSteering: Bool {
        guard canChooseSteering, case .steer(let runID) = delivery else { return false }
        return runID == current.detail.stopRunId
    }

    private var isQueueing: Bool {
        question == nil && !isSteering && (current.detail.summary.status == "running" || current.queuePaused)
    }

    private var send: ChatSession.Action {
        let destination: ChatSession.Destination
        if let question {
            destination = .answer(question)
        } else if let attachment {
            destination = .file(name: attachment.name, data: attachment.data)
        } else if isSteering {
            destination = .steer(runID: current.detail.stopRunId)
        } else {
            destination = .lead
        }
        return .send(draft.wrappedValue, to: destination)
    }

    private var sendLabel: LocalizedStringKey {
        if question != nil { return "Send answer" }
        if isSteering { return "Steer current run" }
        if isQueueing { return "Queue message" }
        if attachment != nil { return "Send attachment" }
        return "Send message"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            if let attachment {
                DraftAttachment(file: attachment) { session.setAttachment(nil, in: chatID) }
            }
            if preparing || incoming != nil { ProgressView("Preparing attachment…").font(.footnote).padding(.horizontal) }
            if draft.wrappedValue.utf16.count > 20_000 {
                Label("Message too long. Shorten it to send.", systemImage: "exclamationmark.circle")
                    .font(.footnote)
                    .foregroundStyle(ConvokeStyle.attention)
                    .padding(.horizontal, 10)
            }
            HStack(spacing: 5) {
                let accepts = current.canSend && session.supportsFiles && question == nil
                if accepts {
                    SendFileButton(incoming: $incoming, preparing: $preparing) { file in
                        if attachment != nil { replacement = file }
                        else { session.setAttachment(file, in: chatID); focused = true }
                    }
                    .alert("Replace attachment?", isPresented: Binding(
                        get: { replacement != nil }, set: { if !$0 { replacement = nil } }
                    ), presenting: replacement) { file in
                        Button("Replace") { session.setAttachment(file, in: chatID); focused = true }
                        Button("Cancel", role: .cancel) {}
                    } message: { _ in Text("One attachment per message. Your text will stay in the draft.") }
                }
                let placeholder = question != nil ? "Your answer" : attachment == nil ? "Message Convoke" : "Add a message"
                MessageEditor(text: draft, focused: $focused, placeholder: placeholder,
                              pasteImage: accepts ? { image in
                                  if let image { incoming = image } else { pasteFailed = true }
                              } : nil)
                    .overlay(alignment: .leading) {
                        if draft.wrappedValue.isEmpty {
                            Text(placeholder).foregroundStyle(.secondary).lineLimit(1).allowsHitTesting(false).accessibilityHidden(true)
                        }
                    }
                    .alert("Couldn’t paste this image", isPresented: $pasteFailed) { Button("OK") {} }
                    .privacySensitive()
                if canChooseSteering {
                    deliveryMode
                } else if isQueueing {
                    HStack(spacing: 5) {
                        Image(systemName: "tray")
                        if !typeSize.isAccessibilitySize { Text("Queue") }
                    }
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(ConvokeStyle.muted)
                    .accessibilityLabel("Queue message")
                }
                if let runID = current.stopRunID {
                    Button(role: .destructive) { review(.stop(runID)) } label: {
                        Image(systemName: "stop.fill")
                            .font(.system(size: 14, weight: .semibold))
                            .foregroundStyle(ConvokeStyle.attention)
                            .frame(width: 38, height: 38)
                            .background(ConvokeStyle.raised, in: Circle())
                            .frame(width: 44, height: 44)
                            .contentShape(Circle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Stop Run")
                }
                let canSubmit = current.permits(send) && !session.busy && !preparing && incoming == nil
                Button { review(send) } label: {
                    Image(systemName: isSteering ? "bolt.fill" : "arrow.up")
                        .font(.system(size: 16, weight: .bold))
                        .foregroundStyle(canSubmit ? ConvokeStyle.canvas : ConvokeStyle.muted)
                        .frame(width: 39, height: 39)
                        .background(canSubmit ? ConvokeStyle.accent : ConvokeStyle.raised, in: Circle())
                        .frame(width: 44, height: 44)
                        .contentShape(Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(sendLabel)
                .disabled(!canSubmit)
            }
        }
        .padding(7)
        .modifier(ComposerSurface(solid: solid))
        .disabled(session.busy)
        .onChange(of: canChooseSteering) { _, enabled in
            if !enabled { delivery = .queue }
        }
        .onChange(of: current.detail.stopRunId) { _, _ in
            delivery = .queue
        }
    }

    private var deliveryMode: some View {
        Menu {
            Button {
                delivery = .queue
            } label: {
                Label("Queue until the current run finishes", systemImage: !isSteering ? "checkmark" : "tray")
            }
            Button {
                delivery = .steer(current.detail.stopRunId)
            } label: {
                Label("Steer the current run", systemImage: isSteering ? "checkmark" : "bolt")
            }
        } label: {
            HStack(spacing: 5) {
                Image(systemName: isSteering ? "bolt" : "tray")
                if !typeSize.isAccessibilitySize { Text(isSteering ? "Steer" : "Queue") }
                Image(systemName: "chevron.down").font(.system(size: 8, weight: .semibold))
            }
            .font(.caption.weight(.semibold))
            .foregroundStyle(ConvokeStyle.muted)
            .padding(.horizontal, 9)
            .frame(minWidth: 44, minHeight: 44)
            .contentShape(Rectangle())
        }
        .accessibilityLabel("Message delivery mode")
        .accessibilityValue(isSteering ? "Steer" : "Queue")
    }

}

private struct ComposerSurface: ViewModifier {
    let solid: Bool
    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: 28, style: .continuous)
        if solid {
            content.background(ConvokeStyle.raised, in: shape)
        } else if #available(iOS 26, *) {
            content.glassEffect(.regular, in: shape)
        } else {
            content.background(.regularMaterial, in: shape)
                .overlay(shape.stroke(.quaternary))
        }
    }
}

extension ChatSession.Action {
    var label: String {
        switch self {
        case .send(_, .answer): "Answer"
        case .send(_, .steer): "Steer"
        case .send(_, .file): "Send File"
        case .send(_, .lead): "Send"
        case .stop: "Stop Run"
        case .decide(let decision, _): decision == .allow ? "Allow Once" : "Deny"
        }
    }

    var role: ButtonRole? {
        if case .send = self { return nil }
        return .destructive
    }

    var prompt: String {
        switch self {
        case .send(_, .answer): "Send this answer?"
        case .send(_, .steer): "Steer the active run?"
        case .send(_, .file): "Send this file to desktop?"
        case .send(_, .lead): "Send to desktop?"
        case .stop: "Stop this run?"
        case .decide(let decision, _): decision == .allow ? "Allow this request once?" : "Deny this request?"
        }
    }

    func summary(for title: String) -> String {
        switch self {
        case .send(let text, .answer(let question)):
            "\(question.prompt)\n\nYour answer\n\(text)\n\nThis may resume paid work in “\(title)”."
        case .send(_, .steer):
            "Desktop may queue this message if steering is unavailable. Work in “\(title)” may use paid credits."
        case .send(let text, .file(let name, let data)):
            "\(name) (\(data.count) bytes)\n\n\(text)\n\nConvoke Desktop 1.0.15 or later can share this file with the provider for “\(title)”. This may use paid credits."
        case .send(_, .lead): "Sending to “\(title)” may start paid work on your desktop."
        case .stop: "This interrupts the current run in “\(title)”."
        case .decide(_, let approval): "\(approval.agent) · \(approval.title)\n\n\(approval.details)\n\n\(approval.justification)"
        }
    }
}
