import ConvokeDomain
import SwiftUI

struct ChatComposer: View {
    let session: ChatSession
    let current: ChatSession.Transcript
    let chatID: String
    let focused: FocusState<Bool>.Binding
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
                attachmentChip(attachment)
            }
            TextField(question == nil ? "Message Convoke" : "Write your answer", text: draft, axis: .vertical)
                .font(.body)
                .textFieldStyle(.plain)
                .lineLimit(1...5)
                .foregroundStyle(ConvokeStyle.text)
                .tint(ConvokeStyle.accent)
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .focused(focused)
                .privacySensitive()
            if draft.wrappedValue.utf16.count > 20_000 {
                Label("Message too long. Shorten it to send.", systemImage: "exclamationmark.circle")
                    .font(.footnote)
                    .foregroundStyle(ConvokeStyle.attention)
                    .padding(.horizontal, 10)
            }
            HStack(spacing: 5) {
                if current.canSend && session.supportsFiles && question == nil && attachment == nil {
                    SendFileButton { attachment in
                        session.setAttachment(attachment, in: chatID)
                        delivery = .queue
                    }
                }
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
                Spacer(minLength: 0)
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
                let canSubmit = current.permits(send) && !session.busy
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
        .background(ConvokeStyle.panel, in: RoundedRectangle(cornerRadius: 22))
        .overlay {
            RoundedRectangle(cornerRadius: 22)
                .strokeBorder(focused.wrappedValue ? ConvokeStyle.accent : ConvokeStyle.line)
                .allowsHitTesting(false)
        }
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

    private func attachmentChip(_ attachment: ChatSession.Attachment) -> some View {
        HStack(spacing: 8) {
            Label(attachment.name, systemImage: "doc")
                .font(.subheadline.weight(.medium))
                .lineLimit(1)
                .foregroundStyle(ConvokeStyle.text)
                .padding(.leading, 11)
                .privacySensitive()
            Button {
                session.setAttachment(nil, in: chatID)
            } label: {
                Image(systemName: "xmark")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(ConvokeStyle.muted)
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Remove attachment")
        }
        .background(ConvokeStyle.raised, in: RoundedRectangle(cornerRadius: 11))
        .padding(.horizontal, 4)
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
