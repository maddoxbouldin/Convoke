import SwiftUI

struct ChatPreferences: View {
    let device: String
    let supportsLiveUpdates: Bool
    let manageDevices: () -> Void
    @AppStorage("convoke.followUp") private var followUp = "queue"
    @AppStorage("convoke.appearance") private var appearance = "system"
    @AppStorage("convoke.liveActivity") private var liveActivity = true
    @AppStorage("convoke.liveTitles") private var liveTitles = false
    @AppStorage("convoke.liveBackground") private var liveBackground = false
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
                Section {
                    if AgentLiveStatus.isInstalled {
                        Toggle("Show agent activity", isOn: $liveActivity)
                        if liveActivity {
                            Toggle("Show titles and computer names", isOn: $liveTitles)
                            Toggle("Background updates", isOn: $liveBackground)
                                .disabled(!supportsLiveUpdates && !liveBackground)
                            if liveBackground && supportsLiveUpdates {
                                Text(ActivityDelivery.shared.status).font(.footnote).foregroundStyle(.secondary)
                            }
                        }
                    } else {
                        Label("Activity extension unavailable", systemImage: "lock.iphone")
                    }
                } header: {
                    Text("Lock Screen and Dynamic Island")
                } footer: {
                    if AgentLiveStatus.isInstalled {
                        Text("Names can appear on the Lock Screen when enabled. Background updates use Apple push notifications for the connected computer only. They include counts and statuses without titles.")
                        if !supportsLiveUpdates {
                            Text("To enable background updates, use a push-enabled build and connect with controls to a computer configured for Apple push notifications.")
                        }
                    } else {
                        Text("Install Convoke with the Live Activity extension to see agent status on your Lock Screen.")
                    }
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
