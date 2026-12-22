import SwiftUI

struct ChatPreferences: View {
    let device: String
    let manageDevices: () -> Void
    @AppStorage("convoke.followUp") private var followUp = "queue"
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Picker("Follow-up behavior", selection: $followUp) {
                        Text("Queue").tag("queue")
                        Text("Steer").tag("steer")
                    }
                    .pickerStyle(.menu)
                } footer: {
                    Text("Queue sends your message after the current turn. Steer adds it to the running turn when supported. Attachments use the queue.")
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
