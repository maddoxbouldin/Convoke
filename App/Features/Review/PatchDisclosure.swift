import ConvokeDomain
import SwiftUI

struct ReviewCounts: View {
    let added, removed: Int?
    var body: some View {
        HStack(spacing: 6) {
            if let added { Text("+\(added)").foregroundStyle(ConvokeStyle.online).accessibilityLabel("\(added) added") }
            if let removed { Text("−\(removed)").foregroundStyle(.red).accessibilityLabel("\(removed) removed") }
        }
        .font(.caption.monospacedDigit().weight(.semibold))
    }
}

struct PatchDisclosure: View {
    let patch: SharedPatch
    let source: String
    @State private var expanded = false
    @State private var reviewed = false

    var body: some View {
        DisclosureGroup(isExpanded: $expanded) {
            LazyVStack(alignment: .leading, spacing: 0) {
                ForEach(patch.lines.indices, id: \.self) { index in
                    let line = patch.lines[index]
                    let tint = color(line.kind)
                    Text(verbatim: line.text)
                        .font(.system(.caption, design: .monospaced))
                        .foregroundStyle(tint)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(tint.opacity(line.kind == .context ? 0 : 0.11))
                }
            }
            .textSelection(.enabled)
            Button {
                reviewed.toggle()
                if reviewed { expanded = false }
            } label: {
                Label(reviewed ? "Mark unread" : "Mark reviewed", systemImage: reviewed ? "circle" : "checkmark.circle")
            }
            .buttonStyle(.borderless)
            .accessibilityHint("Only while this review is open.")
        } label: {
            HStack {
                VStack(alignment: .leading, spacing: 4) {
                    Text(verbatim: patch.name).font(.subheadline.weight(.medium))
                    Text(verbatim: source).font(.caption).foregroundStyle(.secondary)
                }
                Spacer()
                if reviewed {
                    Image(systemName: "checkmark.circle.fill").foregroundStyle(ConvokeStyle.online)
                        .accessibilityLabel("Reviewed")
                }
                ReviewCounts(added: patch.added, removed: patch.removed)
            }
        }
        .onChange(of: patch) { _, _ in expanded = false; reviewed = false }
    }

    private func color(_ kind: SharedPatch.Kind) -> Color {
        switch kind {
        case .addition: ConvokeStyle.online
        case .deletion: .red
        case .header: .secondary
        case .context: .primary
        }
    }
}
