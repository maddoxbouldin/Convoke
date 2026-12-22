import SwiftUI

struct ChatPreferences: View {
    let device: String
    let manageDevices: () -> Void
    @AppStorage("convoke.followUp") private var followUp = "queue"
    @AppStorage("convoke.appearance") private var appearance = "system"
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Picker("Appearance", selection: $appearance) {
                        Text("System").tag("system")
                        Text("Light").tag("light")
                        Text("Dark").tag("dark")
                    }
                    .pickerStyle(.menu)
                }
                Section {
                    Picker("Follow-up behavior", selection: $followUp) {
                        Text("Queue").tag("queue")
                        Text("Steer").tag("steer")
                    }
                    .pickerStyle(.menu)
                } footer: {
                    Text("Queue waits for the current turn to finish. Steer sends your follow-up right away when supported. Attachments always queue.")
                }
                Section("Connected computer") {
                    Button(action: manageDevices) {
                        HStack {
                            Label(device, systemImage: "desktopcomputer")
                                .lineLimit(1)
                                .privacySensitive()
                            Spacer()
                            Image(systemName: "chevron.forward")
                                .font(.footnote.weight(.semibold))
                                .foregroundStyle(.secondary)
                        }
                    }
                    .foregroundStyle(ConvokeStyle.text)
                }
            }
            .navigationTitle("Settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }
}
