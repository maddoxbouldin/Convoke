import SwiftUI

struct ManagementPage<Content: View>: View {
    @ViewBuilder let content: Content

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 26) {
                content
            }
            .frame(maxWidth: 680)
            .padding(.horizontal, 20)
            .padding(.top, 12)
            .padding(.bottom, 28)
            .frame(maxWidth: .infinity)
        }
        .scrollDismissesKeyboard(.interactively)
    }
}

struct ManagementSection<Content: View>: View {
    let title: LocalizedStringKey
    @ViewBuilder let content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(title)
                .font(.title3.weight(.semibold))
                .accessibilityAddTraits(.isHeader)

            VStack(alignment: .leading, spacing: 0) {
                content
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(ConvokeStyle.panel, in: RoundedRectangle(cornerRadius: 18))
            .overlay {
                RoundedRectangle(cornerRadius: 18)
                    .strokeBorder(ConvokeStyle.line, lineWidth: 1)
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
            }
        }
    }
}

struct ManagementRow: View {
    let title: Text
    var detail: Text?
    let icon: String
    var destination = false

    var body: some View {
        HStack(alignment: .center, spacing: 13) {
            Image(systemName: icon)
                .font(.body.weight(.medium))
                .foregroundStyle(ConvokeStyle.accent)
                .frame(width: 28)
                .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: 4) {
                title.font(.body.weight(.medium))
                if let detail {
                    detail
                        .font(.subheadline)
                        .foregroundStyle(ConvokeStyle.muted)
                }
            }
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)

            if destination {
                Image(systemName: "chevron.right")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(ConvokeStyle.muted)
                    .accessibilityHidden(true)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .frame(minHeight: 48)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }
}

struct ManagementHint: View {
    let title: LocalizedStringKey
    var icon: String? = nil

    var body: some View {
        Group {
            if let icon {
                Label(title, systemImage: icon)
            } else {
                Text(title)
            }
        }
        .font(.subheadline)
        .foregroundStyle(ConvokeStyle.muted)
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(14)
    }
}

struct ManagementStatus: View {
    let status: String

    private var color: Color {
        switch status {
        case "running", "active", "working": ConvokeStyle.online
        case "waiting", "waiting_for_input", "needs_input", "error", "failed", "paused": ConvokeStyle.attention
        default: ConvokeStyle.muted
        }
    }

    var body: some View {
        HStack(spacing: 7) {
            Circle()
                .fill(color)
                .frame(width: 7, height: 7)
                .accessibilityHidden(true)
            Text(verbatim: managementStatusText(status))
                .font(.subheadline)
                .foregroundStyle(ConvokeStyle.muted)
        }
    }
}

func managementStatusText(_ status: String) -> String {
    status.replacingOccurrences(of: "_", with: " ").capitalized
}

extension View {
    func managementField() -> some View {
        padding(12)
            .frame(minHeight: 48)
            .background(ConvokeStyle.raised, in: RoundedRectangle(cornerRadius: 12))
            .overlay {
                RoundedRectangle(cornerRadius: 12)
                    .strokeBorder(ConvokeStyle.line, lineWidth: 1)
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
            }
    }
}
