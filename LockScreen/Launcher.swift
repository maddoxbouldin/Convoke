import SwiftUI
import WidgetKit

private struct Entry: TimelineEntry { let date: Date }

private struct Provider: TimelineProvider {
    func placeholder(in context: Context) -> Entry { Entry(date: .now) }
    func getSnapshot(in context: Context, completion: @escaping (Entry) -> Void) {
        completion(Entry(date: .now))
    }
    func getTimeline(in context: Context, completion: @escaping (Timeline<Entry>) -> Void) {
        completion(Timeline(entries: [Entry(date: .now)], policy: .never))
    }
}

private struct Launcher: View {
    @Environment(\.widgetFamily) private var family
    var body: some View {
        Group {
            if family == .accessoryCircular {
                Image(systemName: "bubble.left.and.bubble.right.fill").font(.title2)
            } else if family == .accessoryInline {
                Label("Convoke", systemImage: "bubble.left.and.bubble.right.fill")
            } else {
                VStack(alignment: .leading) {
                    Label("Convoke", systemImage: "bubble.left.and.bubble.right.fill").font(.headline)
                    Text("Open desktop chats").font(.caption)
                }
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Open Convoke")
        .containerBackground(for: .widget) { Color.clear }
    }
}

@main struct ConvokeLauncher: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "ConvokeLauncher", provider: Provider()) { _ in Launcher() }
            .configurationDisplayName("Convoke")
            .description("Open Convoke without showing messages on your Lock Screen.")
            .supportedFamilies([.accessoryCircular, .accessoryInline, .accessoryRectangular])
    }
}
