import SwiftUI
import ImageIO
import ConvokeDomain

enum AttachmentSource: String, CaseIterable {
    case camera = "Camera", photos = "Photos", files = "Files", paste = "Paste"
    var icon: String {
        switch self {
        case .camera: "camera"
        case .photos: "photo.on.rectangle"
        case .files: "folder"
        case .paste: "doc.on.clipboard"
        }
    }
}

struct AttachmentSheet: View {
    let choose: (AttachmentSource) -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var type

    var body: some View {
        ScrollView {
            VStack(spacing: 16) {
                HStack {
                    Text("Add attachment").font(.headline)
                    Spacer()
                    Button { dismiss() } label: {
                        Image(systemName: "xmark").font(.subheadline.weight(.semibold))
                            .frame(width: 32, height: 32).background(.secondary.opacity(0.12), in: Circle())
                            .frame(width: 44, height: 44)
                    }.accessibilityLabel("Close").tint(.primary)
                }
                LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 10), count: type.isAccessibilitySize ? 1 : 3), spacing: 10) {
                    ForEach([AttachmentSource.camera, .photos, .files], id: \.self) { source in
                        Button { choose(source) } label: {
                            VStack(spacing: 10) {
                                Image(systemName: source.icon).font(.system(size: 26, weight: .medium))
                                Text(source.rawValue).font(.subheadline.weight(.medium))
                            }
                            .frame(maxWidth: .infinity, minHeight: 96)
                            .background(.secondary.opacity(0.11), in: .rect(cornerRadius: 20))
                            .contentShape(.rect(cornerRadius: 20))
                        }.buttonStyle(.plain)
                    }
                }
                Button { choose(.paste) } label: {
                    HStack(spacing: 14) {
                        Image(systemName: AttachmentSource.paste.icon).font(.title3)
                        Text("Paste image or file")
                        Spacer()
                        Image(systemName: "chevron.right").font(.caption.bold()).foregroundStyle(.secondary)
                    }.frame(minHeight: 48).padding(.horizontal, 5).contentShape(Rectangle())
                }.buttonStyle(.plain)
            }.padding(.horizontal, 20).padding(.top, 16)
        }
        .presentationDetents(type.isAccessibilitySize ? [.large] : [.height(285), .large])
        .presentationDragIndicator(.visible)
        .presentationCornerRadius(32)
    }
}

struct DraftAttachment: View {
    let file: ChatSession.Attachment
    let remove: () -> Void
    @State private var thumbnail: CGImage?

    var body: some View {
        HStack(spacing: 10) {
            Group {
                if let thumbnail {
                    Image(decorative: thumbnail, scale: 1).resizable().scaledToFill()
                } else {
                    Image(systemName: "doc.fill").foregroundStyle(ConvokeStyle.accent)
                }
            }
            .frame(width: 56, height: 56)
            .background(.secondary.opacity(0.1)).clipShape(.rect(cornerRadius: 12))
            VStack(alignment: .leading, spacing: 4) {
                Text(verbatim: file.name).font(.subheadline.weight(.medium)).lineLimit(1).truncationMode(.middle)
                Text(file.data.count.formatted(.byteCount(style: .file))).font(.caption).foregroundStyle(.secondary)
            }
            Spacer(minLength: 0)
            Button(action: remove) {
                Image(systemName: "xmark.circle.fill").font(.title3).foregroundStyle(.secondary).frame(width: 44, height: 44)
            }.accessibilityLabel("Remove attachment")
        }
        .padding(7).background(.secondary.opacity(0.1), in: .rect(cornerRadius: 19))
        .privacySensitive()
        .task(id: file) {
            thumbnail = nil
            let image = try? await PreviewDecoder.decode(file.data, limit: 200)
            if !Task.isCancelled { thumbnail = image }
        }
    }
}
