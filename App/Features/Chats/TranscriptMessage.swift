import ConvokeDomain
import ConvokeRemote
import Foundation
import SwiftUI

struct TranscriptMessage<Artifacts: View>: View {
    let message: ChatMessage
    let bridge: DesktopBridge?
    @ViewBuilder let artifacts: () -> Artifacts

    var body: some View {
        Group {
            if message.role == .user {
                HStack(alignment: .top, spacing: 0) {
                    Spacer(minLength: 34)
                    userMessage
                }
            } else {
                assistantMessage
            }
        }
        .foregroundStyle(ConvokeStyle.text)
        .privacySensitive()
    }

    private var userMessage: some View {
        VStack(alignment: .trailing, spacing: 7) {
            Text("You")
                .font(.caption.weight(.medium))
                .foregroundStyle(ConvokeStyle.muted)
                .padding(.trailing, 3)
            VStack(alignment: .leading, spacing: 8) {
                if !message.text.isEmpty {
                    Text(verbatim: message.text)
                        .font(.body)
                        .lineSpacing(3)
                        .textSelection(.enabled)
                }
                fileNames
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 11)
            .background(ConvokeStyle.raised, in: UnevenRoundedRectangle(
                topLeadingRadius: 18, bottomLeadingRadius: 18, bottomTrailingRadius: 6, topTrailingRadius: 18
            ))
            artifacts()
        }
    }

    private var assistantMessage: some View {
        VStack(alignment: .leading, spacing: 10) {
            ReplyHeader(turn: message.turn)
            if !message.text.isEmpty {
                ReplyBody(source: message.text).equatable()
            }
            if let turn = message.turn {
                ChangeCard(turn: turn, chatID: message.chatID, bridge: bridge)
            }
            fileNames
            artifacts()
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder private var fileNames: some View {
        if !message.fileNames.isEmpty {
            Label(message.fileNames.joined(separator: ", "), systemImage: "paperclip")
                .font(.subheadline)
                .foregroundStyle(ConvokeStyle.muted)
        }
    }
}
