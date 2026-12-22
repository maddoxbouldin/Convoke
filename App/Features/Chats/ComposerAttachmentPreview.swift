import ImageIO
import SwiftUI
import UniformTypeIdentifiers

struct ComposerAttachmentPreview: View {
    let attachment: ChatSession.Attachment
    let remove: () -> Void
    @State private var thumbnail: CGImage?

    private var symbol: String {
        let extensionName = (attachment.name as NSString).pathExtension
        let type = UTType(filenameExtension: extensionName)
        if type?.conforms(to: .movie) == true { return "film" }
        if type?.conforms(to: .image) == true { return "photo" }
        return "doc"
    }

    var body: some View {
        HStack(spacing: 10) {
            Group {
                if let thumbnail {
                    Image(decorative: thumbnail, scale: 1)
                        .resizable()
                        .scaledToFill()
                } else {
                    Image(systemName: symbol)
                        .font(.system(size: 17, weight: .medium))
                        .foregroundStyle(ConvokeStyle.muted)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .background(ConvokeStyle.panel)
                }
            }
            .frame(width: 44, height: 44)
            .clipShape(RoundedRectangle(cornerRadius: 8))
            .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: attachment.name)
                    .font(.subheadline.weight(.medium))
                    .lineLimit(1)
                    .truncationMode(.middle)
                Text(verbatim: ByteCountFormatter.string(fromByteCount: Int64(attachment.data.count), countStyle: .file))
                    .font(.caption)
                    .foregroundStyle(ConvokeStyle.muted)
            }
            .accessibilityElement(children: .combine)
            Button(action: remove) {
                Image(systemName: "xmark.circle.fill")
                    .font(.system(size: 17))
                    .foregroundStyle(ConvokeStyle.muted)
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Remove attachment")
        }
        .padding(.vertical, 5)
        .padding(.leading, 5)
        .background(ConvokeStyle.raised, in: RoundedRectangle(cornerRadius: 12))
        .padding(.horizontal, 4)
        .privacySensitive()
        .task(id: attachment) {
            thumbnail = Self.makeThumbnail(attachment.data)
        }
    }

    private static func makeThumbnail(_ data: Data) -> CGImage? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: 132
        ]
        return CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
    }
}
