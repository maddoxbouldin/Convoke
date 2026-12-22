import AVFoundation
import Combine
import Foundation
import Observation
@preconcurrency import Speech

@MainActor @Observable
final class ComposerDictation {
    enum Phase { case idle, authorizing, listening, finishing }

    private(set) var phase: Phase = .idle
    private let engine = AVAudioEngine()
    private let recognizer = SFSpeechRecognizer()
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var recognition: SFSpeechRecognitionTask?
    private var pending: Task<Void, Never>?
    private var operation: UUID?
    private var audioActive = false
    private var previousAudio: (AVAudioSession.Category, AVAudioSession.Mode, AVAudioSession.CategoryOptions)?
    private var hasTap = false
    private var transcript = ""
    private var insert: ((String) -> Void)?

    var isIdle: Bool { phase == .idle }
    var isListening: Bool { phase == .listening }
    var problem: String?
    private(set) var offersSettings = false

    static var interruptions: some Publisher<Notification, Never> {
        NotificationCenter.default.publisher(for: AVAudioSession.interruptionNotification)
            .filter {
                ($0.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt)
                    == AVAudioSession.InterruptionType.began.rawValue
            }
            .receive(on: DispatchQueue.main)
    }

    func start(insert: @escaping (String) -> Void) {
        guard isIdle else { return }
        offersSettings = false
        guard Bundle.main.object(forInfoDictionaryKey: "NSMicrophoneUsageDescription") != nil,
              Bundle.main.object(forInfoDictionaryKey: "NSSpeechRecognitionUsageDescription") != nil,
              let recognizer, recognizer.supportsOnDeviceRecognition else {
            problem = "On-device dictation is unavailable for this language or device. You can use keyboard dictation if it’s available."
            return
        }

        let id = UUID()
        operation = id
        phase = .authorizing
        self.insert = insert
        pending = Task {
            let authorized = await Self.authorizeSpeech()
            guard operation == id else { return }
            guard authorized else {
                fail("Allow Speech Recognition for Convoke in Settings to dictate.", opensSettings: true)
                return
            }
            let microphoneAllowed = await AVAudioApplication.requestRecordPermission()
            guard operation == id else { return }
            guard microphoneAllowed else {
                fail("Allow Microphone access for Convoke in Settings to dictate.", opensSettings: true)
                return
            }
            do {
                try beginAudio(with: recognizer, operation: id)
            } catch {
                fail("The microphone or speech recognizer is currently unavailable.")
            }
        }
    }

    func stop() {
        guard isListening else { return }
        phase = .finishing
        stopInput()
        request?.endAudio()
        pending = Task {
            try? await Task.sleep(for: .seconds(2))
            guard !Task.isCancelled else { return }
            complete()
        }
    }

    // A tap on Finish already stopped the microphone. Save the recognized
    // words before the composer loses its current draft binding.
    func leaveComposer() {
        if phase == .finishing { complete() }
        else { cancel() }
    }

    func cancel() {
        guard !isIdle else { return }
        operation = nil
        pending?.cancel()
        pending = nil
        stopInput()
        request?.endAudio()
        recognition?.cancel()
        request = nil
        recognition = nil
        if audioActive {
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
            audioActive = false
        }
        if let (category, mode, options) = previousAudio {
            try? AVAudioSession.sharedInstance().setCategory(category, mode: mode, options: options)
            previousAudio = nil
        }
        insert = nil
        transcript = ""
        phase = .idle
    }

    nonisolated private static func authorizeSpeech() async -> Bool {
        await withCheckedContinuation { continuation in
            SFSpeechRecognizer.requestAuthorization { status in
                continuation.resume(returning: status == .authorized)
            }
        }
    }

    private func beginAudio(with recognizer: SFSpeechRecognizer, operation id: UUID) throws {
        guard recognizer.isAvailable else { throw CocoaError(.featureUnsupported) }
        let audio = AVAudioSession.sharedInstance()
        previousAudio = (audio.category, audio.mode, audio.categoryOptions)
        try audio.setCategory(.record, mode: .measurement)
        try audio.setActive(true)
        audioActive = true

        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else { throw CocoaError(.featureUnsupported) }

        let request = SFSpeechAudioBufferRecognitionRequest()
        request.requiresOnDeviceRecognition = true
        request.shouldReportPartialResults = true
        request.addsPunctuation = true
        self.request = request
        input.installTap(onBus: 0, bufferSize: 1024, format: format, block: Self.inputTap(request))
        hasTap = true
        engine.prepare()
        try engine.start()
        phase = .listening

        recognition = recognizer.recognitionTask(with: request, resultHandler: Self.resultHandler {
            [weak self] text, isFinal, failed in
            guard let self, operation == id else { return }
            if let text { transcript = text }
            if failed && transcript.isEmpty && isListening {
                fail("Dictation stopped. Tap the microphone to try again.")
            } else if isFinal || failed {
                complete()
            }
        })
    }

    private func stopInput() {
        engine.stop()
        if hasTap {
            engine.inputNode.removeTap(onBus: 0)
            hasTap = false
        }
    }

    private func complete() {
        let final = transcript.trimmingCharacters(in: .whitespacesAndNewlines)
        let insert = self.insert
        cancel()
        if !final.isEmpty { insert?(final) }
    }

    private func fail(_ message: String, opensSettings: Bool = false) {
        cancel()
        offersSettings = opensSettings
        problem = message
    }

    nonisolated private static func inputTap(_ request: SFSpeechAudioBufferRecognitionRequest) -> AVAudioNodeTapBlock {
        { buffer, _ in request.append(buffer) }
    }

    nonisolated private static func resultHandler(
        _ receive: @escaping @MainActor @Sendable (String?, Bool, Bool) -> Void
    ) -> @Sendable (SFSpeechRecognitionResult?, (any Error)?) -> Void {
        { result, error in
            let text = result?.bestTranscription.formattedString
            let isFinal = result?.isFinal == true
            let failed = error != nil
            Task { await receive(text, isFinal, failed) }
        }
    }
}
