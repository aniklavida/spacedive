// English speech with the recognizer that is built into macOS 26. Everything
// stays on this Mac. Reads 16 kHz mono float samples from standard input and
// writes one JSON line for each change of the sentence.
//   mac-speech check   says whether the Mac has the model already
//   mac-speech listen  listens until standard input closes
import AVFoundation
import Foundation
import Speech

func say(_ line: [String: Any]) {
  guard let data = try? JSONSerialization.data(withJSONObject: line) else { return }
  FileHandle.standardOutput.write(data + Data([10]))
}

let rate = 16000
let format = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16000, channels: 1, interleaved: true)!

@available(macOS 26.0, *)
func pickLocale() async -> Locale? {
  let installed = await SpeechTranscriber.installedLocales.filter { $0.language.languageCode == .english }
  let region = Locale.current.region
  return installed.first { $0.region == region }
    ?? installed.first { $0.region == .unitedStates } ?? installed.first
}

@available(macOS 26.0, *)
func input(_ samples: [Int16]) -> AnalyzerInput {
  let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(samples.count))!
  buffer.frameLength = AVAudioFrameCount(samples.count)
  samples.withUnsafeBufferPointer { buffer.int16ChannelData![0].update(from: $0.baseAddress!, count: samples.count) }
  return AnalyzerInput(buffer: buffer)
}

// Writes words while they are spoken. Quick, and sometimes wrong.
@available(macOS 26.0, *)
final class Draft {
  let feed: AsyncStream<AnalyzerInput>.Continuation
  let task: Task<Void, Never>

  init(_ locale: Locale, _ show: @escaping @Sendable (String) async -> Void) {
    let (stream, feed) = AsyncStream<AnalyzerInput>.makeStream()
    self.feed = feed
    task = Task {
      let words = SpeechTranscriber(
        locale: locale, transcriptionOptions: [], reportingOptions: [.volatileResults, .fastResults],
        attributeOptions: [])
      let analyzer = SpeechAnalyzer(modules: [words])
      do {
        try await analyzer.start(inputSequence: stream)
        var settled = ""
        for try await result in words.results {
          if Task.isCancelled { break }
          let part = String(result.text.characters)
          await show(settled + part)
          if result.isFinal { settled += part }
        }
      } catch {}
      await analyzer.cancelAndFinishNow()
    }
  }

  func stop() {
    feed.finish()
    task.cancel()
  }
}

// Hears the whole sentence once more when it is complete. That takes a moment
// and is clearly more accurate than the draft.
@available(macOS 26.0, *)
func transcribe(_ samples: [Int16], _ locale: Locale) async throws -> String {
  let words = SpeechTranscriber(locale: locale, preset: .transcription)
  let analyzer = SpeechAnalyzer(modules: [words])
  let reading = Task {
    var text = ""
    for try await result in words.results { text += String(result.text.characters) }
    return text
  }
  let (stream, feed) = AsyncStream<AnalyzerInput>.makeStream()
  feed.yield(input(samples))
  feed.finish()
  if let end = try await analyzer.analyzeSequence(stream) {
    try await analyzer.finalizeAndFinish(through: end)
  } else {
    await analyzer.cancelAndFinishNow()
  }
  return try await reading.value
}

@available(macOS 26.0, *)
actor Listener {
  let locale: Locale
  var sentence: [Int16] = []
  var lead: [Int16] = []
  var draft: Draft?
  var number = 0
  var shown = ""
  var quiet = 0
  var voiced = 0
  var floor: Float = 0.02
  var peak: Float = 0

  init(_ locale: Locale) { self.locale = locale }

  func tidy(_ text: String) -> String {
    String(text.drop { $0.isWhitespace || ".,…".contains($0) }).trimmingCharacters(in: .whitespacesAndNewlines)
  }

  func show(_ text: String, _ from: Int) {
    let words = tidy(text)
    if from != number || words.isEmpty || words == shown { return }
    shown = words
    say(["text": words, "final": false])
  }

  func take(_ samples: [Int16], loudness: Float) async {
    // The sound of the room: drops at once, rises slowly.
    floor = min(loudness, max(floor, 0.0005) * 1.02)
    if draft == nil {
      // Wait for a voice, and keep the third of a second before it.
      if loudness < max(0.008, floor * 2.5) {
        lead = Array((lead + samples).suffix(rate / 3))
        return
      }
      let mine = number
      draft = Draft(locale) { [weak self] text in await self?.show(text, mine) }
      sentence = lead
      draft?.feed.yield(input(lead + samples))
      lead = []
    } else {
      draft?.feed.yield(input(samples))
    }
    sentence += samples
    peak = max(loudness, peak * 0.995)
    // Quiet is relative to the voice, so a fan or a street does not hide a pause.
    if loudness < max(0.008, floor * 1.6, peak * 0.2) {
      quiet += samples.count
    } else {
      quiet = 0
      voiced += samples.count
    }
    if quiet < rate * 7 / 10 && sentence.count < rate * 28 { return }
    let whole = sentence
    let before = shown
    let spoken = voiced >= rate / 5
    draft?.stop()
    draft = nil
    number += 1
    sentence = []
    shown = ""
    quiet = 0
    voiced = 0
    peak = 0
    if !spoken && before.isEmpty { return }
    let heard = tidy((try? await transcribe(whole, locale)) ?? "")
    let text = heard.isEmpty ? before : heard
    if !text.isEmpty { say(["text": text, "final": true]) }
  }
}

@available(macOS 26.0, *)
func listen() async {
  guard let locale = await pickLocale() else { exit(3) }
  let words = SpeechTranscriber(locale: locale, preset: .transcription)
  guard await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [words])?.sampleRate == 16000 else { exit(4) }
  // Load the model now, so the first sentence does not wait for it.
  guard (try? await transcribe([Int16](repeating: 0, count: rate / 2), locale)) != nil else { exit(5) }
  let listener = Listener(locale)
  let (audio, feed) = AsyncStream<([Int16], Float)>.makeStream()
  Thread.detachNewThread {
    var rest = Data()
    while true {
      let data = FileHandle.standardInput.availableData
      if data.isEmpty { exit(0) }
      rest.append(data)
      // Fifty milliseconds at a time, however the input was cut.
      let step = rate / 20
      var at = 0
      rest.withUnsafeBytes { raw in
        while raw.count - at >= step * 4 {
          var samples = [Int16](repeating: 0, count: step)
          var sum: Float = 0
          for i in 0..<step {
            let value = raw.loadUnaligned(fromByteOffset: at + i * 4, as: Float.self)
            let safe = value.isFinite ? max(-1, min(1, value)) : 0
            sum += safe * safe
            samples[i] = Int16(safe * 32767)
          }
          feed.yield((samples, (sum / Float(step)).squareRoot()))
          at += step * 4
        }
      }
      rest = Data(rest.dropFirst(at))
    }
  }
  say(["ready": true])
  for await (samples, loudness) in audio { await listener.take(samples, loudness: loudness) }
}

guard #available(macOS 26.0, *) else { exit(2) }
if CommandLine.arguments.last == "check" {
  exit(await pickLocale() == nil ? 3 : 0)
}
await listen()
